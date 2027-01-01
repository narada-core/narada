import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import register from '../extensions/participants.ts';
import registerRepeat from '../extensions/repeat-turns.ts';
import registerReadiness from '../extensions/readiness.ts';
import { readiness } from '../extensions/readiness-client.ts';
import registerIdle from '../extensions/idle-compaction.ts';
import { trackSubmissions } from '../extensions/recent-slash-commands.ts';
import registerAuto from '../extensions/auto-compact.ts';
import { convertToLlm, createAgentSession, createEventBus, DefaultResourceLoader, serializeConversation, SessionManager } from '@earendil-works/pi-coding-agent';
import { confirmOption, pickOption, pickModel, pickParticipant } from '../extensions/participant-picker.ts';
import { observeTools, renderedExchange } from '../extensions/participant-rendered.ts';
import { publicationPolicy } from '../communication/publication.ts';
import { sessionDefaults } from '../extensions/participant-settings.ts';

const call = (name, args) => ({ type: 'toolCall', id: 'test', name, arguments: args });
const silent = () => [call('silent', {})];

test('participant menus cycle at both ends, including long lists and confirmations', async () => {
  const items = Array.from({ length: 14 }, (_, i) => `Option ${i + 1}`);
  let input;
  const ui = { onTerminalInput() {}, custom(build) {
    return new Promise(resolve => {
      const list = build({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_, text) => text },
        { matches: (key, name) => name === `tui.select.${key}` }, resolve);
      input(list);
    });
  } };
  input = list => {
    list.handleInput('up');
    assert.match(list.render(80).join('\n'), /→ Option 14\n  \(14\/14\)/);
    list.handleInput('down');
    assert.match(list.render(80).join('\n'), /→ Option 1\n/);
    list.handleInput('confirm');
  };
  assert.equal(await pickOption(ui, 'Participant', items), items[0]);
  input = list => { list.handleInput('up'); list.handleInput('confirm'); };
  assert.equal(await confirmOption(ui, 'Change settings?', 'Check first.'), false);
  input = list => { list.handleInput('down'); list.handleInput('down'); list.handleInput('confirm'); };
  assert.equal(await confirmOption(ui, 'Change settings?', 'Check first.'), true);
  input = list => list.handleInput('cancel');
  assert.equal(await confirmOption(ui, 'Change settings?', 'Check first.'), false);
});

test('model search filters IDs, ignores empty selections and supports Back', async () => {
  const results = [];
  const ctx = { ui: { custom(build) {
    return build({ terminal: { rows: 10 }, requestRender() {} }, { fg: (_, text) => text },
      { matches: (key, action) => action === `tui.select.${key}` }, result => results.push(result));
  } } };
  const open = () => pickModel(ctx, 'Select model', ['alpha', 'deepseek/flash', 'deepseek/pro']);
  const list = await open();
  for (const key of 'DEEPZ') list.handleInput(key);
  assert.ok(list.render(80).includes('No matching models'));
  list.handleInput('confirm');
  assert.deepEqual(results, []);
  list.handleInput('\x7f');
  assert.ok(list.render(80).includes('> deepseek/flash'));
  assert.doesNotMatch(list.render(80).join(' '), /alpha/);
  list.handleInput('down');
  list.handleInput('confirm');
  assert.deepEqual(results, ['deepseek/pro']);
  (await open()).handleInput('cancel');
  assert.deepEqual(results, ['deepseek/pro', undefined]);
});

// The router tests supply deterministic model replies. SDK transport is tested separately.
function fakeSessions(ctx) {
  const complete = ctx.modelRegistry.complete.bind(ctx.modelRegistry);
  return { close() {}, reset() {}, async run({ actor, model, systemPrompt, tools, content, meter, options, check, allowed }) {
    const messages = [{ role: 'user', content, timestamp: Date.now() }];
    let available = tools.filter(t => allowed(t.name));
    for (;;) {
      check();
      const reply = await complete(model, { systemPrompt, tools: available, messages: [...messages] },
        { ...options, ...(meter.options.cacheRetention !== 'none' && { sessionId: actor }), ...meter.options });
      meter.record(model, reply, options.maxTokens);
      check();
      const blocks = reply.content.filter(b => b.type !== 'thinking');
      const call = blocks[0];
      if (blocks.length !== 1 || call.type !== 'toolCall' || !['read', 'shared_results'].includes(call.name)) return reply;
      const tool = available.find(t => t.name === call.name);
      if (!tool) return reply;
      const result = await tool.execute(call.id, call.arguments);
      available = tools.filter(t => allowed(t.name));
      messages.push(reply, { ...result, role: 'toolResult', toolName: call.name, toolCallId: call.id });
    }
  } };
}

// Tests of history, permissions and evidence need consecutive side rounds.
// Set only the required round count. Use setup() for default routing tests.
function consecutive(t, rounds, reply, hooks = {}) {
  const h = setup(t, reply, hooks);
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: rounds });
  return h;
}
function setup(t, reply, hooks = {}) {
  const dir = hooks.dir ?? mkdtempSync(join(tmpdir(), 'native-participants-'));
  const handlers = new Map(), posts = [], requests = [], notices = [], prompts = [];
  let command, dm, inspect, resolver, approve = true;
  const entries = [], renderers = new Map();
  const ctx = {
    cwd: dir, hasUI: true, mode: 'tui', isIdle: () => true,
    sessionManager: { getSessionId: () => 'test', getEntries: () => entries, getSessionFile: () => hooks.persistent ? join(dir, 'session.jsonl') : undefined },
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000 }),
    ui: { setWidget(key, lines) { if (key === 'narada:participant-round') this.round = lines?.join('\n'); }, theme: { fg: (color, text) => `<${color}>${text}</${color}>` }, input: async () => undefined, notify: text => notices.push(text), confirm: async (title, body) => { prompts.push([title, body]); return approve; } },
    modelRegistry: {
      getAvailable: () => ['one', 'two', 'gpt-6-luna'].map(id => ({ provider: 'local', id })),
      async complete(model, context, { signal }) {
        const request = JSON.parse(context.messages[0].content);
        requests.push(request);
        const direct = Object.hasOwn(request, 'question');
        assert.deepEqual(context.tools.map(tool => tool.name), direct ? [] : ['publish', 'silent']);
        const result = await reply(request, signal, context.systemPrompt);
        if (direct && typeof result === 'string') return { stopReason: 'stop', content: [{ type: 'text', text: result }] };
        const blocks = typeof result === 'string' ? [call('publish', { text: result })] : result;
        return { stopReason: blocks.some(b => b.type === 'toolCall') ? 'toolUse' : 'stop',
          content: [{ type: 'thinking', text: 'not public' }, ...blocks] };
      },
    },
  };
  let tool, tools = ['ls', 'manage_participants'];
  const events = createEventBus();
  if (!hooks.mainOnly) register({
    events,
    getCommands: () => [{ name: 'snippet', source: 'prompt' }, { name: 'participants', source: 'extension' }],
    registerEntryRenderer: (type, render) => renderers.set(type, render),
    registerMessageRenderer: hooks.stock ? () => {} : undefined,
    sendUserMessage: (text, { onSubmission, ...options }) => {
      if (hooks.forward) return hooks.forward('sendUserMessage', text, options);
      hooks.beforeSend?.(text);
      const submissionReceipt = Object.freeze({});
      onSubmission?.(submissionReceipt, hooks.submissionOutcome?.(text), hooks.withdraw && (() => hooks.withdraw(submissionReceipt)));
      const message = { role: 'user', content: text };
      posts.push({ message, options, submissionReceipt, start: (source = 'extension') => {
        assert.equal(fire('input', { source, text, submissionReceipt }).action, 'continue');
        fire('before_agent_start', { messageType: 'user', prompt: text, submissionReceipt });
      } });
    },
    appendEntry: hooks.appendEntry ?? ((customType, data) => entries.push({ type: 'custom', customType, data })),
    appendUsage: hooks.appendUsage ?? (record => entries.push({ type: 'usage', ...record })),
    registerTool: definition => { tool = definition; },
    getActiveTools: () => tools,
    getAllTools: () => tools.map(name => ({ name, sourceInfo: { source: 'builtin' } })),
    setActiveTools: names => { tools = names; },
    on: (event, handle) => handlers.set(event, handle),
    registerToolRenderer: fn => { resolver = fn; },
    registerShortcut: (key, spec) => hooks.shortcuts?.set(key, () => spec.handler(ctx)),
    registerCommand: (name, spec) => {
      if (name === 'diagnostics') { inspect = args => spec.handler(args, ctx); return; }
      if (name === 'dm') dm = args => spec.handler(args, ctx);
      else { assert.equal(name, 'participants'); command = args => spec.handler(args, ctx); }
    },
    sendMessage: (message, options) => {
      if (hooks.forward) return hooks.forward('sendCustomMessage', message, options);
      posts.push({ message, options });
    },
  }, dir, hooks.createSessions ?? (() => ({ ...fakeSessions(ctx), reset: (actor, scope = 'all') => hooks.reset?.(actor, scope) })));
  let compactionCommand;
  const registerCompaction = hooks.auto ? registerAuto : registerIdle;
  if (hooks.auto || hooks.idle || hooks.mainOnly) registerCompaction({
    events,
    on(type, handle) {
      const previous = handlers.get(type);
      handlers.set(type, async (event, context) => { await previous?.(event, context); return handle(event, context); });
    },
    registerCommand(name, spec) { assert.equal(name, hooks.auto ? 'auto-compact' : 'idle-compaction'); compactionCommand = spec.handler; },
  }, join(dir, hooks.auto ? 'auto' : 'idle'));
  async function compactionMenu(...steps) {
    const screens = [];
    ctx.ui.select = async (title, items) => {
      screens.push({ title, items });
      if (!steps.length) return 'Back';
      const step = steps.shift();
      const match = items.find(item => item.startsWith(step));
      assert.ok(match, `${title}: missing ${step}`);
      return match;
    };
    ctx.ui.input = async () => steps.shift();
    await compactionCommand('', ctx);
    assert.deepEqual(steps, []);
    return screens;
  }
  const fire = (type, data = {}) => handlers.get(type)({ type, ...data }, ctx);
  t.after(async () => { await fire('session_shutdown'); rmSync(dir, { recursive: true, force: true }); });
  const exchange = submit, mainInputs = [];
  async function submit(text, source = 'interactive', prompt = text, aborted = false, submissionReceipt) {
    if (fire('input', { source, text, submissionReceipt }).action === 'handled') return settle();
    mainInputs.push(prompt);
    fire('before_agent_start', { messageType: 'user', prompt, submissionReceipt, systemPrompt: 'hidden instructions' });
    fire('message_end', { message: { role: 'toolResult', content: [{ type: 'text', text: 'file content' }] } });
    fire('message_end', { message: { role: 'assistant', stopReason: 'stop', usage: hooks.mainUsage, content: [
      { type: 'thinking', text: 'hidden thoughts' }, { type: 'text', text: 'native reply' },
    ] } });
    fire('agent_settled', { aborted });
    await settle();
  }
  const manage = command => tool.execute('id', { command }, undefined, undefined, ctx).then(r => r.content[0].text);
  async function menu(...steps) {
    const errors = [], screens = [];
    ctx.ui.custom = async build => {
      let result;
      const list = build({ requestRender() {}, terminal: { rows: 30 } }, { fg: (_, text) => text },
        { matches: (data, action) => data === ':' + action.split('.').at(-1) }, choice => { result = choice; });
      let step = steps.shift();
      if (!step) return;
      if (typeof step === 'function') {
        step(list);
        return result;
      }
      if (Array.isArray(step)) {
        const [row, column] = step;
        for (let i = 0; i < row; i++) list.handleInput(':down');
        for (let i = 0; i < column; i++) list.handleInput('\x1b[C');
        screens.push({ title: list.render(100).join('\n'), items: [], narrow: list.render(42) });
        list.handleInput(':confirm');
        return result;
      }
      if (step === 'Close viewer') {
        const lines = list.render(80);
        screens.push({ title: lines.join('\n'), lines, items: [] });
        list.handleInput(':down');
        list.handleInput(':confirm');
        return result;
      }
      for (let i = 0; i < 20; i++) {
        if (list.render(100).some(line => line.replace(/^→ [●○] /, '→ ').startsWith(`→ ${step}`) || line.startsWith(`> ${step}`))) {
          list.handleInput(':confirm');
          return result;
        }
        list.handleInput(':down');
      }
      errors.push({ step, screen: list.render(100) });
    };
    ctx.ui.select = async (title, items) => {
      screens.push({ title, items });
      const step = steps.shift();
      if (step === undefined) return;
      const match = items.find(item => item.startsWith(step));
      if (!match) errors.push({ title, items, step });
      return match;
    };
    ctx.ui.input = async () => steps.shift();
    ctx.ui.editor = async (title, prefill) => {
      screens.push({ title, prefill, items: [] });
      return steps.shift();
    };
    await command('');
    assert.deepEqual(errors, []);
    assert.deepEqual(steps, []);
    return screens;
  }
  return { dir, ctx, entries, renderers, mainInputs, ui: ctx.ui, dm, inspect, menu, idle: compactionMenu, auto: compactionMenu, events, command, posts, requests, notices, prompts, fire, exchange, submit, resolver, manage, tools: () => tools, reject: () => { approve = false; } };
}

test('idle panel reacts to pause, rename and resume without a clock tick', async t => {
  const h = setup(t, silent);
  let row;
  h.ui.setWidget = (key, rows) => { if (key === 'narada:participant-activity') row = rows?.[0]; };
  await h.command('connect local/one');
  assert.match(row, /Idle/);
  await h.command('pause A');
  assert.match(row, /Paused/);
  await h.command('name A Luna');
  assert.match(row, /Luna.*Paused/);
  await h.command('resume A');
  assert.match(row, /Luna.*Idle/);
});

test('Alt+S toggles the displayed panel and the participant menu restores Automatic', async t => {
  const shortcuts = new Map();
  const h = setup(t, silent, { shortcuts, persistent: true });
  const toggle = shortcuts.get('alt+s');
  const rows = new Map();
  h.ui.setWidget = (key, lines) => lines ? rows.set(key, lines.join('\n')) : rows.delete(key);
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', statusVisibility: 'activity or failure' });
  await toggle(); // Disconnected: no override.
  await h.fire('session_start');
  await h.command('connect local/one');
  assert.equal(rows.size, 0);
  await toggle();
  assert.match(rows.get('narada:participant-activity'), /Idle/);
  await toggle();
  await h.exchange('hidden turn');
  assert.equal(rows.size, 0);
  await toggle();
  assert.match(rows.get('narada:participant-round'), /Round 1 complete/);
  assert.match(rows.get('narada:participant-activity'), /response silent/);
  await h.fire('session_shutdown', { reason: 'reload' });
  await h.fire('session_start', { reason: 'reload' });
  assert.match(rows.get('narada:participant-activity'), /Idle/);
  await h.menu('Participant Status Panel', 'Automatic');
  assert.equal(rows.size, 0);
});

// Run the repeat settlement hook first. The native terminal probe loads participants first.
async function repeatSession(t, reply, { models = 'local/one', defaults, createSessions, persistent, stock } = {}) {
  const h = setup(t, reply, { createSessions, persistent, stock });
  if (defaults) sessionDefaults(h.dir, 'test').save(defaults);
  await h.fire('session_start');
  await h.command(`connect ${models}`);
  const commands = new Map(), handlers = new Map(), sent = [];
  let start;
  const checkpoints = [], retries = [];
  registerRepeat({ events: h.events, getCommands: () => [...commands.keys()].map(name => ({ name })), appendEntry(type, data) {
    if (type === 'narada:cycle-progress-v1') checkpoints.push(data);
    if (type === 'narada:cycle-retry-v1') retries.push(data);
  }, sendUserMessage: text => { sent.push(text); start = AsyncLocalStorage.snapshot(); },
    on: (name, fn) => handlers.set(name, fn), registerCommand: (name, spec) => commands.set(name, spec.handler) });
  const ctx = { ...h.ctx, mode: 'sdk', sessionManager: { ...h.ctx.sessionManager, getBranch: () => [] }, isIdle: () => true, ui: { ...h.ui, setStatus() {} } };
  const run = (args = '2 check scope') => commands.get('repeat')(args, ctx);
  async function complete(aborted = false) {
    const text = sent.at(-1);
    start(() => {
      h.fire('input', { source: 'extension', text });
      h.fire('before_agent_start', { messageType: 'user', prompt: text });
      handlers.get('before_agent_start')({ messageType: 'user', prompt: text }, ctx);
    });
    await handlers.get('agent_start')({}, ctx);
    const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Main reply' }] };
    h.fire('message_end', { message });
    await handlers.get('message_end')({ message }, ctx);
    await handlers.get('agent_settled')({ aborted }, ctx);
    await h.fire('agent_settled', { aborted });
  }
  async function runCycle(prompts, cycles) {
    ctx.sessionManager.getBranch = () => prompts.map(data => ({ type: 'custom', customType: 'narada:cycle-input-v1', data }));
    await commands.get('repeat-cycle')(`${prompts.length} ${cycles} --yes`, ctx);
  }
  return { ...h, sent, checkpoints, retries, run, runCycle, complete, startRepeat: () => handlers.get('session_start')({}, ctx), cancel: () => commands.get('repeat-cancel')('', ctx) };
}

for (const execution of ['sequential', 'parallel']) for (const followUps of [1, 2]) {
  test(`repeat steps have independent admission; ordinary inputs keep reservations (${execution}, limit ${followUps})`, async t => {
    const results = [];
    const prompts = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
    for (const cycle of [false, true]) {
      const h = await repeatSession(t, silent, { models: 'local/one local/two', defaults: { trigger: 'on', execution, followUps } });
      if (cycle) await h.runCycle(prompts, 1);
      for (const prompt of prompts) {
        if (cycle) { assert.equal(h.sent.at(-1), prompt); await h.complete(); }
        else await h.submit(prompt);
      }
      results.push(h.requests.map(r => [r.actor, r.messages[0].text, r.earlierPublicInputs]));
    }
    for (const actor of ['A', 'B']) {
      assert.deepEqual(results[0].filter(([id]) => id === actor).map(([, input]) => input),
        followUps === 1 ? ['one', 'four', 'seven'] : ['one', 'two', 'six', 'seven']);
      assert.deepEqual(results[1].filter(([id]) => id === actor), prompts.map(input => [actor, input, undefined]));
    }
  });
}

const threeSpeakers = 'local/one local/two local/one';
for (const execution of ['sequential', 'parallel']) test(`repeat step input snapshots: ${execution}`, async t => {
  const h = await repeatSession(t, r => `post-${r.actor}`, { models: threeSpeakers, defaults: { execution, priority: 'list order' } });
  await h.runCycle(['review', 'repair'], 2);
  for (const prompt of ['review', 'repair', 'review', 'repair']) {
    const before = h.requests.length;
    await h.complete();
    const calls = h.requests.slice(before).sort((a, b) => a.actor.localeCompare(b.actor));
    assert.deepEqual(calls.map(r => r.actor), ['A', 'B', 'C']);
    const expected = [{ author: 'O', text: prompt }, { author: 'P', text: 'Main reply' }];
    for (const r of calls) {
      assert.deepEqual(r.messages, expected);
      assert.deepEqual(r.newOperatorIndexes, [0]);
      assert.deepEqual(r.newMainIndexes, [1]);
      if (execution === 'sequential') expected.push({ author: r.actor, text: `post-${r.actor}` });
    }
  }
  assert.equal(h.posts.length, 12);
});

for (const stock of [false, true]) for (const followUps of [1, 2]) test(`Main consumption does not replay a shared post (stock ${stock}, limit ${followUps})`, async t => {
  const h = await repeatSession(t, r => r.actor === 'A' && r.messages[0].text === 'review' ? 'markA' : silent(),
    { models: threeSpeakers, stock, defaults: { trigger: 'on', followUps, priority: 'list order' } });
  await h.runCycle(['review', 'repair'], 1);
  await h.complete();
  assert.equal(h.requests.length, 3);
  const [post] = h.posts;
  if (stock) h.fire('before_agent_start', { messageType: 'custom', message: post.message });
  else post.start();
  h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'follow-up' }] } });
  await h.fire('agent_settled'); await settle();
  assert.equal(h.requests.length, followUps === 1 ? 3 : 6);
  for (const r of h.requests.slice(3)) assert.deepEqual(r.messages, [{ author: 'P', text: 'follow-up' }]);
  await h.complete();
  for (const r of h.requests.slice(-3)) {
    assert.equal(r.messages[0].text, 'repair');
    assert.equal(r.earlierPublicInputs, undefined);
  }
  for (const actor of ['B', 'C']) assert.equal(h.requests.filter(r => r.actor === actor && r.messages.some(m => m.text === 'markA')).length, 1);
});

test('sequential sharing checks delivery, exclusions and recipient without an extra peer call', async t => {
  const h = await repeatSession(t, r => r.actor === 'A' ? 'blocked' : r.actor === 'B' ? '@C directed' : 'last',
    { models: threeSpeakers, defaults: { priority: 'list order', trigger: 'on', followUps: 4 } });
  await h.command('delivery deny A B');
  await h.command('context C exclude A');
  await h.runCycle(['review'], 1);
  await h.complete(); await settle();
  assert.deepEqual(h.requests.map(r => r.messages.slice(2)), [[], [], [{ author: 'B', text: '@C directed' }]]);
});

test('a shared post alone cannot start a turn or recall a previous speaker', async t => {
  const h = await repeatSession(t, r => `post-${r.actor}`, { models: threeSpeakers, defaults: { priority: 'list order' } });
  await h.command('context B exclude O');
  await h.command('context B exclude P');
  await h.runCycle(['check'], 1);
  await h.complete();
  assert.deepEqual(h.requests.map(r => [r.actor, r.messages.slice(2)]), [['A', []], ['C', [{ author: 'A', text: 'post-A' }]]]);
});

for (const audience of ['Main only', 'peers only']) test(`sequential repeat respects ${audience}`, async t => {
  const h = await repeatSession(t, r => r.actor === 'A' ? 'marker' : silent(),
    { models: threeSpeakers, defaults: { priority: 'list order', audience, trigger: 'on', followUps: 3 } });
  await h.runCycle(['review'], 1);
  await h.complete(); await settle();
  const extra = audience === 'Main only' ? [] : [{ author: 'A', text: 'marker' }];
  assert.deepEqual(h.requests.map(r => r.messages.slice(2)), [[], extra, extra]);
  assert.equal(h.posts.length, audience === 'Main only' ? 1 : 0);
});

test('each cycle step delivers the current prompt and Main reply once, including the final step', async t => {
  const h = await repeatSession(t, silent, { defaults: { trigger: 'on', followUps: 4 } });
  await h.runCycle(['review', 'repair'], 2);
  for (const prompt of ['review', 'repair', 'review', 'repair']) {
    assert.equal(h.sent.at(-1), prompt);
    const before = h.requests.length;
    await h.complete();
    assert.equal(h.requests.length, before + 1);
    assert.deepEqual(h.requests.at(-1).messages, [{ author: 'O', text: prompt }, { author: 'P', text: 'Main reply' }]);
  }
  assert.equal(h.sent.length, 4);
});

test('repeat waits through the final turn and releases the prompt for later ordinary input', async t => {
  const h = await repeatSession(t, silent);
  await h.run('5 check scope');
  for (let i = 1; i <= 5; i++) {
    assert.equal(h.sent.length, i);
    await h.complete();
    assert.equal(h.requests.length, i);
    assert.match(h.ui.round, /Round 1 complete/);
    assert.deepEqual(h.requests.at(-1).messages, [{ author: 'O', text: 'check scope' }, { author: 'P', text: 'Main reply' }]);
  }
  await h.submit(h.sent.at(-1), 'extension');
  assert.equal(h.requests.length, 5, 'Main-only boundary after repeat');
  await h.submit(h.sent.at(-1), 'interactive');
  assert.equal(h.requests.length, 6);
  assert.equal(h.requests.at(-1).messages[0].text, h.sent.at(-1));
  await h.run();
  await h.complete(true);
  assert.equal(h.requests.length, 6);
  assert.equal(h.sent.length, 6);
});

test('direct repeat requests do not start Main and have independent admission', async t => {
  const h = await repeatSession(t, silent);
  await h.runCycle(['@A first', '@A reserved', 'next Main'], 1);
  assert.deepEqual(h.requests.map(r => r.messages), ['@A first', '@A reserved'].map(text => [{ author: 'O', text }]));
  assert.deepEqual(h.sent, ['next Main']);
  assert.deepEqual(h.checkpoints.filter(e => e.phase === 'recipient').map(e => e.outcome), ['intentional silence', 'intentional silence']);
  assert.doesNotMatch(h.notices.join(' '), /Auto-reply limit reached/);
  await h.complete();
  assert.equal(h.requests.at(-1).messages[0].text, 'next Main');
});

for (const [command, outcome] of [['delivery deny O A', 'prohibited'], ['pause A', 'unavailable']]) {
  test(`direct cycle records ${outcome} without redirecting to Main`, async t => {
    const h = await repeatSession(t, silent);
    await h.command(command);
    await h.runCycle(['@A private target'], 1);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.checkpoints.map(c => [c.phase, c.closed, c.outcome]), [['recipient', false, outcome], ['conversation', true, undefined]]);
  });
}

test('two direct timeouts update only the original step after the cycle closes', { timeout: 6000 }, async t => {
  const late = Promise.withResolvers();
  t.after(() => late.resolve(silent()));
  const h = await repeatSession(t, () => late.promise, { defaults: { timeout: 1 } });
  await h.runCycle(['@A check'], 1);
  assert.equal(h.checkpoints[0].outcome, 'retry pending');
  assert.equal(h.checkpoints[1].closed, true);
  for (let i = 0; i < 100 && !h.retries.length; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(h.retries, [{ id: h.checkpoints[0].id, step: 1, outcome: 'retry timed out' }]);
  assert.equal(h.checkpoints.length, 2);
  assert.equal(h.requests.length, 2);
});

test('Main response is saved before participant work, and conversation closure waits', async t => {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  t.after(() => reply.resolve(silent()));
  const h = await repeatSession(t, () => { started.resolve(); return reply.promise; });
  await h.runCycle(['final'], 1);
  const work = h.complete();
  await started.promise;
  assert.deepEqual(h.checkpoints.map(c => [c.phase, c.completed, c.closed]), [['recipient', 1, false]]);
  reply.resolve(silent()); await work; await settle();
  assert.deepEqual(h.checkpoints.map(c => [c.phase, c.completed, c.closed]), [['recipient', 1, false], ['conversation', 1, true]]);
});

test('a direct retry and an identical deferred step have separate outcomes', { timeout: 6000 }, async t => {
  let calls = 0;
  const started = Promise.withResolvers(), retry = Promise.withResolvers();
  t.after(() => retry.resolve({ stopReason: 'toolUse', content: silent() }));
  const h = await repeatSession(t, silent, { defaults: { trigger: 'on', followUps: 6 }, createSessions: () => ({
    close() {}, reset() {}, async run() {
      if (++calls === 1) return { stopReason: 'error', errorMessage: 'HTTP 503', content: [] };
      if (calls === 2) { started.resolve(); return retry.promise; }
      return { stopReason: 'toolUse', content: silent() };
    },
  }) });
  const running = h.runCycle(['@A same', '@A same', 'final'], 1);
  await started.promise; await settle();
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.checkpoints.map(c => [c.completed, c.phase]), [[1, 'recipient'], [1, 'conversation']]);
  assert.equal(h.checkpoints[0].outcome, 'retry pending');
  retry.resolve({ stopReason: 'toolUse', content: silent() });
  await running; await settle();
  assert.deepEqual(h.retries, [{ id: h.checkpoints[0].id, step: 1, outcome: 'intentional silence' }]);
  assert.deepEqual(h.checkpoints.filter(c => c.phase === 'recipient').map(c => c.outcome), ['retry pending', 'intentional silence']);
  assert.deepEqual(h.sent, ['final']);
  await h.complete();
});

test('direct repeat delivery uses the original identity after a rename', async t => {
  const h = await repeatSession(t, silent, { models: 'local/one local/two', defaults: { trigger: 'on', followUps: 5 } });
  await h.command('name A Luna');
  await h.runCycle(['start', 'Luna, check'], 1);
  await h.command('name A First');
  await h.command('name B Luna');
  await h.complete();
  assert.deepEqual(h.sent, ['start']);
  assert.equal(h.requests.at(-1).actor, 'A');
  assert.deepEqual(h.requests.at(-1).messages, [{ author: 'O', text: 'Luna, check' }]);
});

test('a repeat prompt uses the session auto-reply limit instead of forcing one round', async t => {
  const h = await repeatSession(t, silent);
  await h.command('auto-reply A on');
  await h.menu('Session settings', 'Conversation', 'Auto-reply limit', 'Edit', '9999');
  await h.runCycle(['review'], 1);
  await h.complete();
  assert.equal(h.requests.length, 1);
  await h.submit('@A check again', 'interactive');
  assert.equal(h.requests.length, 2);
  assert.ok(!h.notices.some(text => text.includes('Auto-reply limit reached')));
});

test('identical ordinary input cannot claim a repeat dispatch', async t => {
  const h = await repeatSession(t, silent, { defaults: { trigger: 'on', followUps: 2 } });
  await h.run('1 same');
  await h.submit(h.sent[0], 'extension');
  assert.equal(h.requests[0].messages[0].text, h.sent[0]);
  await h.complete();
  assert.equal(h.requests[1].messages[0].text, 'same');
});

test('cancel during a slow participant response prevents dispatch of the next iteration', async t => {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  const h = await repeatSession(t, () => { started.resolve(); return reply.promise; });
  await h.run();
  const pending = h.complete();
  await started.promise;
  assert.equal(h.sent.length, 1);
  await h.cancel();
  reply.resolve('Current iteration only');
  await pending;
  assert.equal(h.sent.length, 1);
  assert.equal(h.posts[0].message.content, 'Current iteration only');
});

test('an editor interrupt during the participant wait stops repeat dispatch', async t => {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  const h = await repeatSession(t, () => { started.resolve(); return reply.promise; });
  await h.startRepeat();
  await h.run();
  const pending = h.complete();
  await started.promise;
  h.events.emit('narada:participant-interrupt', undefined);
  reply.resolve(silent());
  await pending;
  assert.equal(h.sent.length, 1);
});

for (const [runs, priority] of [[1, 'least recently served'], [2, 'list order'], [3, 'least recently served'], [0, 'list order']]) {
  test(`three participants: ${runs} side turns, ${priority}`, async t => {
    const h = await repeatSession(t, silent, { models: 'local/one local/one local/one',
      defaults: { execution: 'parallel', trigger: 'on', followUps: 9999, runs, priority } });
    await h.runCycle(['review', 'repair'], 2);
    const rounds = [];
    for (const prompt of ['review', 'repair', 'review', 'repair']) {
      assert.equal(h.sent.at(-1), prompt);
      const start = h.requests.length;
      await h.complete();
      const actors = h.requests.slice(start).map(r => r.actor);
      assert.equal(actors.length, runs || 3);
      assert.equal(new Set(actors).size, actors.length);
      rounds.push(actors.sort().join(''));
    }
    if (runs === 1) assert.deepEqual(rounds, ['A', 'B', 'C', 'A']);
    if (runs === 2) assert.deepEqual(rounds, ['AB', 'AB', 'AB', 'AB']);
    assert.equal(h.sent.length, 4);
    assert.deepEqual(h.posts, []);
  });
}

for (const publishers of ['A', 'ABC']) test(`three participants: ${publishers} publish on each cycle step`, async t => {
  const h = await repeatSession(t, ({ actor }) => publishers.includes(actor) ? `post-${actor}` : silent(),
    { models: 'local/one local/one local/one', defaults: { execution: 'parallel', trigger: 'on', followUps: 4 } });
  await h.runCycle(['review', 'repair'], 2);
  for (const prompt of ['review', 'repair', 'review', 'repair']) {
    assert.equal(h.sent.at(-1), prompt);
    const start = h.posts.length;
    await h.complete();
    assert.deepEqual(h.posts.slice(start).map(p => p.message.content ?? p.message).sort(),
      [...publishers].map(actor => `post-${actor}`));
  }
  assert.equal(h.sent.length, 4);
});

for (const stalled of ['ABC', 'B']) test(`Grothendieck: parallel cycle with stalled ${stalled}`, { timeout: 10000 }, async t => {
  const barrier = Promise.withResolvers(), late = Promise.withResolvers();
  const signals = new Map();
  t.after(() => { barrier.resolve(); late.resolve('stale'); });
  const h = await repeatSession(t, async ({ actor }, signal) => {
    if (signals.has(actor)) return silent(); // The independent retry has its own response.
    signals.set(actor, signal);
    // The scheduler also aborts the signal on normal turn cleanup.
    if (signals.size === 3) barrier.resolve();
    await barrier.promise;
    return stalled.includes(actor) ? late.promise : silent();
  }, { models: 'local/one local/one local/one',
    defaults: { execution: 'parallel', trigger: 'on', followUps: 9999, timeout: 1 } });
  await h.runCycle(['first', 'second'], 1);
  await h.complete();
  assert.deepEqual([...signals.keys()].sort(), ['A', 'B', 'C']);
  assert.equal(new Set(signals.values()).size, 3);
  for (const [actor, signal] of signals) {
    assert.equal(signal.reason?.message, stalled.includes(actor) ? 'Turn timed out' : 'Turn closed', actor);
  }
  assert.deepEqual(h.sent, ['first', 'second']);
  late.resolve('stale');
  await settle();
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.sent, ['first', 'second']);
  await h.complete(true);
});

test('a background retry blocks readiness only when its stock Pi post awaits delivery', async t => {
  const retry = Promise.withResolvers();
  let calls = 0;
  const h = setup(t, silent, { stock: true, createSessions: () => ({
    close() {}, reset() {}, async run() {
      if (++calls === 1) return { stopReason: 'error', errorMessage: 'HTTP 503', content: [] };
      return retry.promise;
    },
  }) });
  const handlers = {}, pi = { events: h.events, on: (key, fn) => { handlers[key] = fn; }, registerCommand() {} };
  registerReadiness(pi);
  const ctx = { ...h.ctx, hasPendingMessages: () => false, sessionManager: { getBranch: () => [] }, ui: { setStatus() {} } };
  handlers.session_start({}, ctx);
  t.after(() => handlers.session_shutdown());
  const gate = readiness(pi, 'Schedule');
  await h.command('connect local/one');
  await h.exchange('first'); await settle();
  assert.equal(calls, 2);
  assert.ok(gate.ready(ctx));
  retry.resolve({ stopReason: 'toolUse', content: [call('publish', { text: 'answer' })] });
  await settle();
  assert.equal(h.posts.length, 1);
  assert.equal(gate.ready(ctx), false);
  h.fire('message_start', { message: { ...h.posts[0].message, role: 'custom' } });
  assert.ok(gate.ready(ctx));
});

test('participant timeout releases repeat and a late reply cannot publish', { timeout: 5000 }, async t => {
  const late = Promise.withResolvers();
  const retry = Promise.withResolvers(), calls = [];
  const h = await repeatSession(t, ({ messages }) => {
    calls.push(messages.map(m => m.text));
    if (calls.length === 1) return late.promise;
    if (calls.length === 2) return retry.promise;
    return silent();
  }, { defaults: { trigger: 'on', followUps: 3 } });
  await h.menu('Default settings', 'Resource limits', 'Public timeout', 'Edit', '1');
  await h.runCycle(['first', 'second', 'third'], 1);
  await h.complete();
  assert.match(h.ui.round, /Round 1 complete.*timed out/);
  assert.deepEqual(h.sent, ['first', 'second']);
  await h.complete();
  assert.deepEqual(h.sent, ['first', 'second', 'third']);
  late.resolve('too late');
  await settle();
  assert.deepEqual(h.posts, []);
  assert.deepEqual(calls, [['first', 'Main reply'], ['first', 'Main reply']]);
  retry.resolve('retry succeeded');
  await settle();
  assert.deepEqual(h.posts.map(p => p.message.content), ['retry succeeded']);
  assert.deepEqual(calls.slice(2), [['second', 'Main reply']]);
  assert.deepEqual(h.sent, ['first', 'second', 'third']);
  await h.complete(true);
});

for (const timeoutFirst of [true, false]) test(`provider error and timeout share one retry (timeout first: ${timeoutFirst})`, { timeout: 6000 }, async t => {
  const calls = [], late = Promise.withResolvers(), delivered = Promise.withResolvers();
  t.after(() => late.resolve({ stopReason: 'toolUse', content: [call('publish', { text: 'stale' })] }));
  const h = await repeatSession(t, silent, { defaults: { timeout: 1, trigger: 'on', followUps: 2 }, createSessions: () => ({
    close() {}, reset() {}, async run({ content }) {
      calls.push(JSON.parse(content).messages[0].text);
      if (calls.at(-1) === 'second') {
        delivered.resolve();
        return { stopReason: 'toolUse', content: silent() };
      }
      if (calls.length === (timeoutFirst ? 1 : 2)) return late.promise;
      return { stopReason: 'error', errorMessage: 'HTTP 503', content: [] };
    },
  }) });
  await h.runCycle(['first', 'second'], 1);
  await h.complete();
  await h.complete();
  await delivered.promise;
  await settle();
  assert.deepEqual(calls, ['first', 'first', 'second']);
  assert.deepEqual(h.posts, []);
});

test('a provider retry during format correction does not restart the format allowance', async t => {
  const channels = [];
  const h = await repeatSession(t, silent, { defaults: { invalid: 'retry once' }, createSessions: () => ({
    close() {}, reset() {}, async run({ channel }) {
      channels.push(channel);
      if (channels.length === 2) return { stopReason: 'error', errorMessage: 'HTTP 503', content: [] };
      return { stopReason: 'stop', content: [{ type: 'text', text: 'invalid' }] };
    },
  }) });
  await h.run('1 check');
  await h.complete();
  await settle();
  assert.deepEqual(channels, ['public', 'retry', 'retry']);
  assert.deepEqual(h.posts, []);
});

test('all conversation settings have muted captions and the auto-reply limit accepts 1–9999', async t => {
  const h = setup(t, silent);
  const edit = value => h.menu('Session settings', 'Conversation', 'Auto-reply limit', 'Edit', value);
  const screens = await edit('99');
  const defaults = await h.menu('Default settings', 'Conversation', 'Back');
  const rows = [screens, defaults].flatMap(list => list.find(s => s.title.endsWith('› Conversation')).items.slice(0, -1));
  assert.equal(rows.length, 17);
  assert.ok(rows.some(row => row.startsWith('Participant status')));
  assert.ok(rows.some(row => row.startsWith('Require response')));
  for (const row of rows) assert.match(row, / — <muted>.+<\/muted>$/);
  assert.equal(sessionDefaults(h.dir, 'test').values.followUps, 99);
  await edit('9999');
  assert.equal(sessionDefaults(h.dir, 'test').values.followUps, 9999);
  await edit('10000');
  assert.equal(sessionDefaults(h.dir, 'test').values.followUps, 9999);
  await edit('1');
  assert.equal(sessionDefaults(h.dir, 'test').values.followUps, 1);
});

test('Main auto-reply shortcut needs confirmation and the menu can switch it off', async t => {
  const h = setup(t, () => 'public reply');
  await h.command('connect local/one');
  h.ui.confirm = async () => false;
  await h.menu('A (', 'Main auto-reply: Off — <muted>No extra side rounds. Posts still go to Main.</muted>');
  await h.exchange('first');
  h.ui.confirm = async () => true;
  await h.command('auto-reply A on');
  await h.exchange('second');
  await h.menu('A (', 'Main auto-reply: On — <muted>Main replies can start more side rounds.</muted>');
  await h.exchange('third');
  assert.deepEqual(h.posts.map(p => p.options.deliverAs), ['steer', 'steer']);
});

test('repeat does not wait for approval; an approved draft uses native submission', async t => {
  const h = await repeatSession(t, () => 'Review this');
  await h.menu('Default settings', 'Conversation', 'Main auto-reply', 'On');
  await h.command('publication A approve');
  await h.run();
  await h.complete();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.posts, []);
  h.ui.select = async () => 'Publish';
  await h.command('review A');
  assert.equal(h.posts[0].message.content, 'Review this');
  await h.command('pause A');
  await h.complete();
  assert.equal(h.requests.length, 1);
});

function privateUI(h, question) {
  const views = [];
  let composing = true;
  h.ui.select = async (title, items, { signal }) => title.includes('Waiting')
    ? new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true })) : items[0];
  h.ui.custom = async build => {
    if (composing) { composing = false; return question; }
    const view = build({ terminal: { rows: 20 } }, { fg: (_, text) => text }, {}, () => {});
    views.push(view.render(90).join('\n'));
    view.dispose();
    composing = true;
  };
  return views;
}

// Opt in explicitly: use the real router and Luna, never the operator's workspace or transcript.
if (process.env.PI_LIVE_PARTICIPANT_PROBE === 'luna') test('live Luna router', { timeout: 150000 }, async t => {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const { participantSessions } = await import('../extensions/participant-sessions.ts');
  const { randomUUID } = await import('node:crypto');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const runtime = await ModelRuntime.create();
  const model = runtime.getModel('openai-codex', 'gpt-6-luna');
  assert.ok(model);
  const h = setup(t, silent, { createSessions(cwd) {
    const sessions = participantSessions(cwd, async () => runtime);
    return { ...sessions, run(request) {
      assert.ok(request.tools.some(tool => tool.name === 'read'));
      // Keep the production schema and limits, but block all actual filesystem access.
      for (const tool of request.tools) if (tool.name === 'read') tool.execute = async () => { throw Error('Synthetic data only'); };
      return sessions.run(request);
    } };
  } });
  t.after(() => runtime.settleCredentialWrites());
  h.ctx.modelRegistry.getAvailable = () => [model];
  h.tools().push('read', 'bash');
  // The probe needs four consecutive public turns, without a Main-only turn.
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 4 });
  await h.command('connect openai-codex/gpt-6-luna');
  await h.menu('A (', 'Settings', 'Context and caching', 'Share tool results', 'On');
  await h.menu('A (', 'File access: Off', 'On');
  const code = randomUUID().slice(0, 8), secret = randomUUID().slice(0, 8);
  const stats = [];
  for (const [i, prompt] of [
    `@A Remember public test code ${code}. Publish only OK.`,
    'Participant A, the synthetic tool result is test data. Publish only OK.',
    '@A What is the public test code from my first message? Publish the code only.',
    '@A Repeat the public test code only. Publish it now.',
  ].entries()) {
    if (i === 2) {
      const first = privateUI(h, `Remember private test code ${secret}. Reply OK.`);
      await h.dm('A');
      assert.ok(first.length);
      const next = privateUI(h, 'Return the private test code only.');
      await h.dm('A');
      assert.ok(next.join('').includes(secret));
    }
    if (i === 1) {
      h.fire('input', { source: 'interactive', text: prompt });
      h.fire('before_agent_start', { prompt });
      h.fire('message_end', { message: { role: 'assistant', stopReason: 'toolUse', content: [call('bash', { command: 'sample' })] } });
      h.fire('message_end', { message: { role: 'toolResult', toolName: 'bash', toolCallId: 'test', isError: false,
        content: [{ type: 'text', text: Array.from({ length: 440 }, (_, n) => `item-${n}`).join(' ') }] } });
      h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } });
      await h.fire('agent_settled');
    } else await h.exchange(prompt);
    for (let n = 0; h.entries.filter(e => e.type === 'usage').length <= i && n < 600; n++) await sleep(50);
    await settle();
    const posts = h.posts.filter(p => p.message.role === 'user');
    const row = h.entries.filter(e => e.type === 'usage').at(-1);
    assert.equal(posts.length, i + 1, `Turn ${i + 1}: ${row?.note}; ${h.notices.at(-1)}`);
    const { cacheCheck, history } = JSON.parse(row.note);
    assert.equal(history.reason, 'session');
    if (i === 1) assert.equal(history.rows, 3);
    if (i) assert.equal(cacheCheck.key, 'unchanged');
    if (i >= 2) assert.ok(posts.at(-1).message.content.includes(code));
    stats.push({ turn: i + 1, rows: history.rows, key: cacheCheck.key, input: row.usage.input, cached: row.usage.cacheRead });
  }
  assert.ok(!JSON.stringify([h.posts, h.entries]).includes(secret));
  console.table(stats);
});

test('file access shows the current value and does not grant access on entry', async t => {
  const h = setup(t, silent);
  h.tools().push('read');
  await h.command('connect local/one');
  const before = h.prompts.length;
  const screens = await h.menu('A (', 'File access: Off', 'Back');
  assert.ok(screens[0].items.includes('Publication: Automatic'));
  assert.ok(screens[0].items.includes('File access: Off'));
  assert.deepEqual(screens[1].items, ['Off · Current', 'On', 'File limits', 'Back']);
  assert.equal(h.prompts.length, before);
  await h.menu('A (', 'File access: Off', 'On');
  await h.menu('A (', 'File access: On', 'On');
  assert.equal(h.prompts.length, before + 1);
  assert.match(h.prompts.at(-1)[1], /participant post can trigger a file read/);
});

for (const fail of [false, true]) test(`threshold summary releases repeat and combines pending inputs (failure: ${fail})`, { timeout: 6000 }, async t => {
  const release = Promise.withResolvers(), combined = Promise.withResolvers();
  t.after(() => release.resolve('cancelled'));
  const calls = [], posted = [];
  let attempts = 0;
  const h = await repeatSession(t, silent, { defaults: { trigger: 'on', followUps: 4 }, models: 'local/one local/two', createSessions: () => ({
    close() {}, reset() {}, async run({ actor, content, deferCompaction }) {
      const rows = JSON.parse(content).messages.map(m => m.text);
      calls.push([actor, rows]);
      if (actor === 'A' && rows[0] === 'first') {
        deferCompaction();
        return { stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'publish', arguments: { text: 'accepted' } }] };
      }
      if (actor === 'A') combined.resolve(rows);
      return { stopReason: 'toolUse', content: silent() };
    },
    async compact() {
      attempts++;
      posted.push(h.posts.length);
      return release.promise;
    },
  }) });
  await h.runCycle(['first', 'second', 'third'], 1);
  for (let n = 0; n < 3; n++) await h.complete();
  assert.deepEqual(h.sent, ['first', 'second', 'third']);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(posted, [1]);
  assert.deepEqual(calls.map(([id]) => id), ['A', 'B', 'B', 'B']);
  release.resolve(fail ? 'compaction failed' : 'compacted');
  if (fail) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 2);
    assert.ok(h.notices.some(s => s.includes('paused: compaction failed. 4 pending')));
    h.ui.select = async () => undefined;
    await h.command('resume A');
    assert.equal(calls.length, 4);
    h.ui.select = async (_, items) => items[1];
    await h.command('resume A');
  }
  assert.deepEqual(await combined.promise, ['second', 'Main reply', 'third', 'Main reply']);
  assert.equal(h.posts.length, 1);
  assert.equal(calls.length, 5);
});

test('status and history keep the response, both compaction attempts and the original prompt reference', async t => {
  const h = await repeatSession(t, silent, { persistent: true, defaults: { trigger: 'on' }, createSessions: () => ({
    close() {}, reset() {}, publicContextPercent: () => 48,
    async run({ deferCompaction }) {
      deferCompaction('threshold');
      return { stopReason: 'toolUse', content: silent() };
    },
    async compact(...args) {
      args[7]('rate-limit');
      return 'compaction failed';
    },
  }) });
  await h.runCycle(['private-test-prompt', 'second'], 1);
  await h.complete();
  await new Promise(resolve => setImmediate(resolve));
  await h.command('status');
  assert.match(h.notices.at(-1), /response silent · compaction failed · Paused .*context 48%/);
  await h.inspect('actor=A operation=compaction failure=rate-limit prompt=1');
  const rows = h.notices.at(-1).split('\n');
  assert.equal(rows.length, 2);
  for (const [i, row] of rows.entries()) {
    assert.match(row, /failure=rate-limit cycle=[a-f0-9-]+ prompt=1$/);
    assert.ok(row.includes(`compaction #${2-i} failed Background`));
    assert.doesNotMatch(row, /private-test-prompt/);
  }
});

test('pending delivery rechecks restrictions and excludes inputs received during a pause', { timeout: 6000 }, async t => {
  const calls = [], release = Promise.withResolvers();
  const h = await repeatSession(t, silent, { defaults: { trigger: 'on', followUps: 3 }, createSessions: () => ({
    close() {}, reset() {}, async run({ content, deferCompaction }) {
      calls.push(JSON.parse(content).messages.map(m => m.text));
      if (calls.length === 1) deferCompaction('threshold');
      return { stopReason: 'toolUse', content: silent() };
    },
    async compact() { return release.promise; },
  }) });
  await h.runCycle(['first', 'pending', 'paused'], 1);
  await h.complete();
  await h.complete();
  await h.command('pause A');
  release.resolve('cancelled');
  await h.complete();
  await h.command('delivery deny P A');
  await h.command('resume A');
  await settle();
  assert.deepEqual(calls, [['first', 'Main reply'], ['pending']]);
});

test('overflow combines old and new inputs once and pauses on a second overflow', { timeout: 6000 }, async t => {
  const release = Promise.withResolvers(), calls = [];
  let summaries = 0;
  const h = await repeatSession(t, silent, { defaults: { trigger: 'on', followUps: 2 }, createSessions: () => ({
    close() {}, reset() {}, async run({ content, deferCompaction }) {
      calls.push(JSON.parse(content).messages.map(m => m.text));
      deferCompaction('overflow');
      return { stopReason: 'error', content: [], errorMessage: 'Your messages resulted in 65000 tokens.' };
    },
    async compact() { summaries++; return release.promise; },
  }) });
  await h.runCycle(['first', 'second'], 1);
  await h.complete();
  await h.complete();
  assert.equal(calls.length, 1);
  release.resolve('compacted');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['first', 'Main reply'], ['first', 'Main reply', 'second', 'Main reply']]);
  assert.equal(summaries, 1);
  assert.ok(h.notices.some(s => s.includes('paused: context overflow. Required: 65000 tokens')));
  assert.deepEqual(h.posts, []);
});

test('public compaction uses its own inactivity setting and timeout label', { timeout: 5000 }, async t => {
  const h = setup(t, silent, { createSessions: () => ({
    close() {}, reset() {}, async run({ startActivity, options }) {
      startActivity('compaction');
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      options.signal.throwIfAborted();
    },
  }) });
  await h.command('connect local/one');
  await h.menu('A (', 'Compaction', 'Automatic compaction inactivity (seconds): 600', 'Edit', '1');
  const work = [];
  h.events.on('narada:participant-work', completion => work.push(completion));
  await h.exchange('summarize');
  await Promise.all(work);
  assert.match(h.ui.round, /compaction timed out/);
  assert.deepEqual(h.posts, []);
});

test('Compact now explains a short history before it offers another attempt', async t => {
  const h = setup(t, silent, { createSessions: () => ({
    close() {}, reset() {}, async compact(_, channel) { return channel === 'public' ? 'too short' : 'no history'; },
  }) });
  await h.command('connect local/one');
  const screens = await h.menu('A (', 'Compaction', 'Compact now', 'Back');
  const index = screens.findIndex(s => s.title === 'Participants › A › Compaction');
  const result = screens[index + 1];
  assert.match(result.title, /No history was compacted\nPublic: too short\nPrivate: no history/);
  assert.match(result.title, /Wait for more messages/);
  assert.deepEqual(result.items, ['Back']);
  assert.equal(screens[index + 2].title, 'Participants › A › Compaction');
});

test('participant compaction defaults, manual action, threshold validation and Main opt-in', async t => {
  const calls = [], thresholds = [];
  const h = setup(t, silent, { createSessions: () => ({
    close() {}, reset() {}, async compact(actor, channel) { calls.push([actor, channel]); return 'compacted'; },
    async run(request) { thresholds.push([request.actor, request.threshold]); return { stopReason: 'toolUse', content: silent() }; },
  }) });
  await h.command('connect local/one local/two');
  await h.fire('session_compact', { reason: 'manual' });
  assert.deepEqual(calls, []);
  const screens = await h.menu('A (', 'Compaction', 'Compact now', 'Back', 'Compact on /compact: Off', 'On',
    'Compact on threshold: 35%', 'Edit', '101', 'Compact on threshold: 35%', 'Edit', '75');
  assert.ok(screens.some(screen => screen.items.some(s => s.startsWith('Compact on threshold: 75%'))));
  assert.ok(h.notices.some(s => s.includes('Invalid Compact on threshold')));
  assert.ok(screens.some(s => s.title.includes('Public: compacted\nPrivate: compacted')));
  const both = [['A', 'public'], ['A', 'private']];
  assert.deepEqual(calls, both);
  for (const reason of ['threshold', 'overflow']) await h.fire('session_compact', { reason });
  assert.deepEqual(calls, both);
  await h.fire('session_compact', { reason: 'manual' });
  assert.deepEqual(calls, [...both, ...both]);
  await h.exchange('check');
  assert.deepEqual(thresholds, [['A', 75], ['B', 35]]);
  await h.menu('A (', 'Compaction', 'Compact on /compact: On', 'Off');
  await h.fire('session_compact', { reason: 'manual' });
  assert.equal(calls.length, 4);
});

test('Main threshold settings persist, inherit and reset independently', async t => {
  const h = setup(t, silent, { auto: true });
  h.ctx.getContextUsage = () => undefined;
  const status = async (...steps) => (await h.auto(...steps)).at(-1).title;
  assert.match(await status(), /35% \(Built-in\)/);
  for (const invalid of ['0', '101', '1.5']) assert.match(await status('This session', 'Set percentage', invalid), /35% \(Built-in\)/);
  assert.match(await status('This project', 'Set percentage', '45'), /45% \(This project\)/);
  assert.match(await status('All projects', 'Set percentage', '40'), /45% \(This project\)/);
  assert.match(await status('This session', 'Off'), /Off \(This session\)/);
  const next = setup(t, silent, { auto: true, dir: h.dir });
  next.ctx.getContextUsage = () => undefined;
  assert.match((await next.auto())[0].title, /Off \(This session\)/);
  assert.match(await status('This session', 'Inherit (45%)'), /45% \(This project\)/);
  h.ctx.cwd = join(h.dir, 'other');
  assert.match(await status(), /40% \(All projects\)/);
  assert.match(await status('All projects', 'Use built-in'), /35% \(Built-in\)/);
});

test('mid-turn checks are opt-in, inherit separately and never interrupt an incomplete turn', async t => {
  const h = setup(t, silent, { auto: true });
  let tokens = 350, calls = 0;
  Object.assign(h.ctx, { model: { contextWindow: 1000 }, getContextUsage: () => ({ tokens, contextWindow: 1000, percent: tokens / 10 }) });
  h.ctx.modelRegistry.streamSimple = () => {
    calls++;
    return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'Summary' }] }) };
  };
  const prior = { type: 'custom', customType: 'test' };
  const turn = (changes = {}) => h.fire('turn_end', { outcome: 'completed', messageEntryId: 'call', toolResults: [{}], entries: [prior],
    context: { canContinue: true, contextEntries: [
      { sourceEntry: { id: 'prompt' }, messages: [{ role: 'user', content: 'Check the file' }] },
      { sourceEntry: { id: 'call' }, messages: [] },
    ] }, ...changes });
  assert.equal(await turn(), undefined);
  await h.auto('This project', 'Mid-turn compaction', 'On');
  await h.auto('This session', 'Mid-turn compaction', 'Off');
  assert.equal(await turn(), undefined);
  await h.auto('This session', 'Mid-turn compaction', 'Inherit (On)');
  await h.auto('This session', 'Off');
  assert.equal(await turn(), undefined);
  await h.auto('This session', 'Inherit (35%)');
  assert.equal(await turn({ outcome: 'aborted' }), undefined);
  assert.equal(await turn({ toolResults: [] }), undefined);
  assert.equal(await turn({ entries: [{ type: 'compaction' }] }), undefined);
  tokens = 349;
  assert.equal(await turn(), undefined);
  assert.equal(calls, 0);
  tokens = 350;
  const result = await turn();
  assert.equal(calls, 1);
  assert.equal(result.entries[0], prior);
  assert.equal(result.entries[1].firstKeptEntryId, 'call');
  assert.equal(result.entries[1].summary, 'Summary');
  assert.equal(result.continue, undefined);
});

test('Main threshold skips participant links, duplicate attempts and early native checks', async t => {
  const calls = [];
  const h = setup(t, silent, { auto: true, createSessions: () => ({
    close() {}, reset() {}, async compact(actor, channel) { calls.push(channel); return 'compacted'; },
  }) });
  let tokens = 349;
  Object.assign(h.ctx, { model: { contextWindow: 1000 }, hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens, contextWindow: 1000, percent: tokens / 10 }),
    compact({ onComplete }) { calls.push('Main'); void h.fire('session_compact', { reason: 'manual' }).then(onComplete); } });
  await h.fire('session_start');
  await h.command('connect local/one');
  await h.menu('A (', 'Compaction', 'Compact on /compact: Off', 'On');
  const check = reason => h.fire('session_before_compact', { reason, preparation: { tokensBefore: tokens } });
  await h.fire('agent_settled');
  assert.deepEqual(calls, []);
  tokens = 350;
  await h.fire('agent_settled');
  await h.fire('agent_settled');
  assert.deepEqual(calls.splice(0), ['Main']);
  await h.auto('This session', 'Set percentage', '95');
  tokens = 920;
  assert.deepEqual(await check('threshold'), { cancel: true });
  tokens = 950;
  await h.fire('before_agent_start', { prompt: 'work' });
  assert.equal(await check('threshold'), undefined);
  await h.fire('agent_settled');
  assert.deepEqual(calls, []);
  await h.auto('This session', 'Off');
  await h.fire('before_agent_start', { prompt: 'work' });
  assert.deepEqual(await check('threshold'), { cancel: true });
  assert.equal(await check('overflow'), undefined);
  assert.equal(await check('manual'), undefined);
  await h.fire('agent_settled');
  assert.deepEqual(calls, []);
  await h.auto('Compact now');
  assert.deepEqual(calls, ['Main', 'public', 'private']);
});

test('idle compaction is opt-in, runs once and does not duplicate manual links', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], period = 30 * 60_000;
  const h = setup(t, silent, { idle: true, createSessions: () => ({
    close() {}, reset() {}, async compact(actor, channel, meter, signal, threshold, minimum) {
      calls.push([actor, channel, minimum]); return 'compacted';
    },
  }) });
  let percent = 20, pending = false;
  Object.assign(h.ctx, { hasPendingMessages: () => pending, getContextUsage: () => ({ percent }),
    compact({ onComplete }) { calls.push('Main'); void h.fire('session_compact', { reason: 'manual' }).then(onComplete); } });
  const tick = async ms => { t.mock.timers.tick(ms); await settle(); };
  await h.fire('session_start');
  await h.command('connect local/one');
  await h.menu('A (', 'Compaction', 'Compact on /compact: Off', 'On');
  await tick(period);
  assert.deepEqual(calls, []);
  const screens = await h.idle('Compact after inactivity: Off', 'On');
  assert.ok(screens.some(s => s.items.some(i => i.startsWith('Minimum context use: 20%'))));
  await tick(period - 1);
  await h.fire('before_agent_start', { prompt: 'work' });
  await tick(period);
  assert.deepEqual(calls, []);
  await h.fire('agent_settled');
  await tick(period - 1);
  assert.deepEqual(calls, []);
  await tick(1);
  await tick(period);
  assert.deepEqual(calls.splice(0), ['Main', ['A', 'public', 20], ['A', 'private', 20]]);
  percent = 19;
  await h.fire('agent_settled');
  await tick(period);
  assert.deepEqual(calls.splice(0), [['A', 'public', 20], ['A', 'private', 20]]);
  await h.idle('Include participants: On', 'Off');
  percent = 25;
  let finish;
  h.events.emit('narada:participant-work', new Promise(resolve => { finish = resolve; }));
  await tick(period);
  assert.deepEqual(calls, []);
  finish();
  await settle();
  await tick(period);
  assert.deepEqual(calls.splice(0), ['Main']);
  pending = true;
  await h.fire('agent_settled');
  await tick(period);
  pending = false;
  await h.fire('agent_settled');
  await h.fire('session_shutdown');
  await tick(period);
  assert.deepEqual(calls, []);
});

test('idle compaction stays with the session that enabled it across switches and reloads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setup(t, silent, { mainOnly: true });
  const calls = [];
  let session = 'first';
  h.ctx.sessionManager.getSessionId = () => session;
  Object.assign(h.ctx, { hasPendingMessages: () => false, getContextUsage: () => ({ percent: 20 }),
    compact({ onComplete }) { calls.push(session); onComplete(); } });
  async function switchTo(id, reason = 'switch') {
    await h.fire('session_shutdown', { reason });
    session = id;
    await h.fire('session_start', { reason });
    t.mock.timers.tick(30 * 60_000);
    await settle();
  }
  await h.fire('session_start');
  await h.idle('Compact after inactivity: Off', 'On');
  await switchTo('second');
  assert.deepEqual(calls, []);
  await switchTo('first');
  await switchTo('first', 'reload');
  assert.deepEqual(calls, ['first', 'first']);
  await h.idle('Compact after inactivity: On', 'Off');
  await switchTo('first', 'reload');
  assert.deepEqual(calls, ['first', 'first']);
});

test('idle compaction works without participants and stops when disabled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setup(t, silent, { mainOnly: true });
  await h.fire('session_start');
  let count = 0;
  Object.assign(h.ctx, { hasPendingMessages: () => false, getContextUsage: () => ({ percent: 25 }),
    compact({ onComplete }) { count++; onComplete(); } });
  await h.idle('Inactivity', '1', 'Minimum context use', '25', 'Compact after inactivity', 'On');
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(count, 1);
  await h.fire('agent_settled');
  await h.idle('Compact after inactivity: On', 'Off');
  t.mock.timers.tick(60_000);
  assert.equal(count, 1);
});

test('settings keep the current group after edits, errors and field cancellation', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.menu('A (', 'Settings', 'Resource limits', 'Output tokens', 'Edit', '0',
    'Output tokens', 'Edit', '710', 'Output tokens per call: 710 [Override]', 'Back',
    'Public timeout', 'Edit', '22', 'Back', 'Context and caching', 'Cache retention', 'Short', 'Back', 'Back');
  assert.ok(h.notices.some(text => text.includes('Invalid Output tokens')));
  await h.menu('A (', 'Settings', 'Resource limits', 'Output tokens per call: 710 [Override]', 'Back', 'Public timeout (seconds): 22 [Override]', 'Back');
  await h.command('status');
  assert.match(h.notices.at(-1), /Public cache: short/);
});

test('effective settings show blocked tools, unsupported reasoning and the model output cap', async t => {
  const h = setup(t, silent);
  h.ctx.modelRegistry.getAvailable = () => [{ provider: 'local', id: 'one', maxTokens: 350 }];
  await h.command('connect local/one');
  await h.menu('A (', 'Settings', 'Context and caching', 'Share tool results', 'On');
  await h.command('delivery deny T A');
  await h.command('status');
  assert.match(h.notices.at(-1), /Share tool results: on \(blocked by delivery rules\)/);
  await h.menu('A (', 'Message sharing', 'Tool previews and results: Delivery blocked', 'Delivery: Blocked', 'Back');
  const screens = await h.menu('A (', 'Effective settings and permissions', 'Back');
  const screen = screens.find(s => s.items.length === 1 && s.items[0] === 'Back').title;
  assert.match(screen, /Tool results: blocked by delivery rules/);
  assert.match(screen, /Output: 350 tokens per call \(model limit\)/);
  assert.match(screen, /no override for this model/);
});

test('the participant prompt states the same output limit as the API request', async t => {
  const prompts = [];
  const h = setup(t, (_request, _signal, prompt) => { prompts.push(prompt); return silent(); });
  const options = withUsage(h);
  await h.command('connect local/one');
  await h.menu('A (', 'Settings', 'Resource limits', 'Output tokens', 'Edit', '8000');
  await h.exchange('check');
  assert.equal(options[0].maxTokens, 8000);
  assert.match(prompts[0], /Output limit: 8000 tokens per call/);
});

test('OpenRouter reasoning replaces effort and keeps the reply target separate from usage', async t => {
  const h = setup(t, silent);
  const model = { provider: 'openrouter', id: 'deepseek/example', api: 'openai-completions', reasoning: true, maxTokens: 30000 };
  h.ctx.modelRegistry.getAvailable = () => [model];
  const calls = [];
  h.ctx.modelRegistry.complete = async (resolved, prompt, options) => {
    const body = { max_tokens: options.maxTokens, reasoning: { effort: 'high' } };
    calls.push(await options.onPayload(body, resolved) ?? body);
    return { stopReason: 'toolUse', content: silent(), usage: { input: 27000, cacheRead: 0, cacheWrite: 0, output: 10500, reasoning: calls.length === 1 ? 9300 : 0 } };
  };
  sessionDefaults(h.dir, 'test').save({ output: 9999, thinking: 'high', trigger: 'on', followUps: 3 });
  await h.command('connect openrouter/deepseek/example');
  await h.menu('A (', 'Settings', 'Resource limits', 'Reasoning tokens per call', 'Edit', '16000');
  await h.exchange('first');
  assert.deepEqual(calls[0], { max_tokens: 25999, reasoning: { max_tokens: 16000 } });
  assert.match(h.ui.round, /10500\/25999 out.*Thinking: 9300 · Reply\/tools: 1200/);
  const entry = h.entries.find(e => e.kind === 'participant');
  assert.equal(entry.usage.output, 10500);
  assert.equal(JSON.parse(entry.note).reasoning, 9300);
  await h.menu('A (', 'Settings', 'Resource limits', 'Reasoning tokens per call', 'Edit', '25000');
  await h.exchange('capped');
  assert.deepEqual(calls[1], { max_tokens: 30000, reasoning: { max_tokens: 20001 } });
  assert.match(h.ui.round, /Split unknown/);
  await h.menu('A (', 'Settings', 'Resource limits', 'Reasoning tokens per call', 'Edit', '0');
  await h.exchange('reset');
  assert.deepEqual(calls[2], { max_tokens: 9999, reasoning: { effort: 'high' } });
});

test('Codex shows only distinct cache policies and the effective output range', async t => {
  const h = consecutive(t, 2, silent);
  const model = { provider: 'local', id: 'one', api: 'openai-codex-responses', maxTokens: 900 };
  h.ctx.modelRegistry.getAvailable = () => [model];
  const options = withUsage(h);
  await h.command('connect local/one');
  await h.menu('Default settings', 'Context and caching', 'Cache retention', 'Long');
  const screens = await h.menu('A (', 'Settings', 'Context and caching', 'Cache retention: Long [Inherited] · Codex: provider default', 'Back');
  assert.deepEqual(screens.find(s => s.title.includes('Codex uses')).items, ['Inherit default · Current', 'Provider default', 'None', 'Back']);
  await h.menu('Default settings', 'Resource limits', 'Output tokens', 'Edit', '1');
  await h.menu('A (', 'Settings', 'Resource limits', 'Output tokens per call: 1 [Inherited] · Effective: 16', 'Edit', '901');
  assert.match(h.notices.at(-1), /16–900/);
  await h.exchange('one');
  assert.equal(options.at(-1).maxTokens, 16);
  assert.equal(options.at(-1).cacheRetention, undefined);
  await h.menu('A (', 'Settings', 'Context and caching', 'Cache retention', 'None');
  await h.exchange('two');
  assert.equal(options.at(-1).cacheRetention, 'none');
});

test('the router forwards only the new question to the private session', async t => {
  const h = setup(t, () => 'private response');
  await h.command('connect local/one');
  privateUI(h, 'first');
  await h.dm('A');
  privateUI(h, 'second');
  await h.dm('A');
  assert.deepEqual(h.requests.at(-1), { actor: 'A', question: 'second' });
});

test('defaults, participant overrides and reset apply to the intended member across reload and removal', async t => {
  const h = consecutive(t, 3, silent);
  const options = withUsage(h);
  await h.menu('Default settings', 'Resource limits', 'Output tokens', 'Edit', '700');
  assert.deepEqual(sessionDefaults(h.dir, 'test').values, { output: 700, trigger: 'on', followUps: 3 });
  assert.deepEqual(sessionDefaults(h.dir, 'another').values, {});
  await h.command('connect local/one local/two');
  await h.menu('B (', 'Settings', 'Resource limits', 'Output tokens per call: 700 [Inherited]', 'Edit', '350');
  await h.exchange('both');
  assert.deepEqual(options.map(o => o.maxTokens), [700, 350]);
  await reload(h);
  await h.command('remove A');
  await h.exchange('retained');
  assert.equal(options.at(-1).maxTokens, 350);
  await h.menu('B (', 'Settings', 'Resource limits', 'Output tokens per call: 350 [Override]', 'Inherit default');
  await h.exchange('inherited');
  assert.equal(options.at(-1).maxTokens, 700);
  await h.menu('Default settings', 'Resource limits', 'Output tokens', 'Edit', '-1');
  assert.match(h.notices.at(-1), /Invalid Output tokens/);
  await h.menu('Default settings', 'Reset settings');
  await h.exchange('built-in');
  assert.equal(options.at(-1).maxTokens, 4000);
  await h.command('management on');
  await assert.rejects(h.manage('settings A'));
});

for (const execution of ['sequential', 'parallel']) {
  for (const limit of [1, 3]) test(`all calls publish: ${execution}, limit ${limit}`, async t => {
    const h = setup(t, () => 'same answer');
    sessionDefaults(h.dir, 'test').save({ execution, trigger: 'on', followUps: limit });
    await h.command('connect local/one local/two');
    await h.submit('one question');
    // Drain every post, including those created while the queue drains.
    // The guard fails the test instead of hanging if the queue grows forever.
    for (let i = 0; i < h.posts.length; i++) {
      assert.ok(i < 2 * limit, 'automatic chain exceeded the configured rounds');
      await h.submit(h.posts[i].message.content, 'extension');
    }
    assert.deepEqual(h.requests.map(r => r.actor), Array(limit).fill(['A', 'B']).flat());
    assert.deepEqual(h.mainInputs, ['one question', ...Array(2 * limit).fill('same answer')]);
  });
}

for (const source of ['interactive', 'extension']) {
  test(`explicit silence without an eligible recipient: ${source}`, async t => {
    const h = setup(t, silent);
    await h.command('connect local/one');
    for (const text of ['Main, stay silent.', 'P: please do not reply. @J respond', 'Main, remain silent. Anyone there?']) {
      const before = h.notices.length;
      await h.submit(text, source);
      assert.deepEqual(h.mainInputs, []);
      assert.equal(h.requests.length, 0);
      assert.equal(h.notices.length, before + 1);
      assert.match(h.notices.at(-1), /not delivered/i);
    }
    await h.submit('Main, stay silently in the room.', source);
    assert.deepEqual(h.mainInputs, ['Main, stay silently in the room.']);
  });

  test(`ambiguous and blocked addresses do not start Main: ${source}`, async t => {
    const h = setup(t, silent);
    h.ctx.modelRegistry.getAvailable = () => ['first-luna', 'second-luna'].map(id => ({ provider: 'local', id }));
    await h.command('connect local/first-luna local/second-luna');
    await h.submit('Luna, answer this.', source);
    assert.match(h.notices.at(-1), /More than one participant/);
    await h.command('delivery deny O A');
    await h.submit('Main, stay silent. @A respond', source);
    assert.match(h.notices.at(-1), /Cannot deliver/);
    await h.command('pause B');
    await h.submit('@B respond', source);
    assert.match(h.notices.at(-1), /paused/);
    assert.deepEqual(h.mainInputs, []);
    assert.equal(h.requests.length, 0);
    assert.equal(h.posts.length, 0);
  });

  test(`direct question at the limit cannot start Main: ${source}`, async t => {
    const h = setup(t, () => 'authorized answer');
    await h.command('connect local/one');
    await h.submit('@A first', source);
    assert.deepEqual(h.requests.map(r => r.actor), ['A']);
    const answer = h.posts.at(-1).message.content;
    assert.equal(answer, 'authorized answer');
    await h.submit('Main, stay silent. @A second', source);
    assert.deepEqual(h.mainInputs, []);
    assert.equal(h.requests.length, 1);
    assert.match(h.notices.at(-1), /not delivered.*limit reached/i);
    await h.submit(answer, 'extension');
    assert.deepEqual(h.mainInputs, [answer]);
  });
}

test('a silent side call reserves the same next input as a publication', async t => {
  const results = [];
  for (const source of ['interactive', 'extension']) {
    const h = setup(t, () => source === 'interactive' ? silent() : 'same');
    await h.command('connect local/one');
    await h.submit('start');
    await h.submit('same', source);
    assert.equal(h.requests.length, 1);
    await h.submit('new input');
    results.push(h.requests.map(r => r.messages));
  }
  assert.equal(results[0].length, 2);
  assert.deepEqual(results[1], results[0]);
});

// Decision A: an automatic call consumes the default round even on failure.
for (const source of ['interactive', 'extension']) {
  test(`reserved input is history only, once: ${source}`, async t => {
    const h = setup(t, silent);
    await h.command('connect local/one');
    await h.submit('start');
    await h.submit('fact-901', source);
    assert.equal(h.requests.length, 1);
    await h.submit('next');
    assert.deepEqual(h.requests[1].earlierPublicInputs, ['fact-901']);
    assert.deepEqual(h.requests[1].newOperatorIndexes, [0]);
    assert.equal(h.requests[1].messages[0].text, 'next');
    await h.submit('ignored', source, 'ignored', true);
    await h.submit('later');
    assert.equal(h.requests[2].earlierPublicInputs, undefined);
  });
}

test('only verified public submissions enter summary recall, including reserved inputs', async t => {
  const facts = [];
  const h = setup(t, silent, { createSessions: () => ({
    reset() {}, close() {},
    async run({ recall }) {
      facts.push(recall?.facts);
      return { stopReason: 'toolUse', content: silent() };
    },
  }) });
  await h.command('connect local/one');
  await h.submit('first');
  await h.submit('not verified', 'extension');
  await h.submit('second');
  await h.submit('verified reserved');
  await h.submit('not verified either', 'extension');
  assert.deepEqual(facts, ['first', 'second', 'verified reserved'].map(text => [{ author: 'O', text }]));
});

test('reserved history cannot survive clear, revocation or a denied input', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.submit('start');
  for (const mode of ['clear', 'revoke', 'deny']) {
    if (mode === 'deny') await h.command('delivery deny O A');
    await h.submit('withheld-902');
    if (mode === 'clear') await h.command('clear-memory A');
    if (mode === 'revoke') await h.command('delivery deny O A');
    if (mode !== 'clear') await h.command('delivery allow O A');
    await h.submit('next');
  }
  assert.equal(h.requests.length, 4);
  assert.doesNotMatch(JSON.stringify(h.requests), /withheld-902/);
});

// Check the reserved input and the next eligible input without a reset.
for (const [text, direct] of [['Unrelated question', false], ['@A respond', true], ['Main, stay silent. @A respond', true]]) {
  test(`default recipients: ${text}`, async t => {
    for (const outcome of ['silent', 'published', 'denied', 'failed', 'cancelled', 'resumed']) {
      for (const source of ['interactive', 'extension']) {
        const pending = Promise.withResolvers();
        let first = true, signal;
        const h = setup(t, (_, active) => {
          if (!first) return silent();
          first = false;
          signal = active;
          if (outcome === 'cancelled') return pending.promise;
          if (outcome === 'failed') throw Error('provider unavailable');
          return ['published', 'denied'].includes(outcome) ? 'answer' : silent();
        });
        await h.command('connect local/one');
        if (outcome === 'denied') await h.command('publication A deny');
        await h.submit('initial question');
        assert.equal(h.requests.length, 1);
        if (outcome === 'cancelled' || outcome === 'resumed') {
          await h.command('pause A');
          if (outcome === 'cancelled') {
            assert.ok(signal.aborted);
            pending.resolve('late answer');
            await settle();
          }
          await h.command('resume A');
        }
        assert.equal(h.posts.length, outcome === 'published' ? 1 : 0);
        // Denied publication does not charge an automatic call.
        const reserved = outcome !== 'denied';
        const label = `${outcome}, ${source}`;
        const notices = h.notices.length;
        await h.submit(text, source);
        assert.deepEqual(h.mainInputs.slice(1), direct ? [] : [text], label);
        const side = () => h.requests.slice(1).map(r => [r.actor, ...r.messages.filter(m => m.author === 'O').map(m => m.text)]);
        assert.deepEqual(side(), reserved ? [] : [['A', text]], label);
        if (reserved && direct) assert.match(h.notices.slice(notices).join(' '), /not delivered.*limit reached/i, label);
        const next = `${text} again`;
        await h.submit(next, source);
        assert.deepEqual(h.mainInputs.slice(1), direct ? [] : [text, next], label);
        assert.deepEqual(side(), reserved ? [['A', next]] : [['A', text], ['A', next]], label);
      }
    }
  });
}

for (const mode of ['deny', 'approve']) {
  test(`a call promoted from ${mode} cannot fund its own next round`, async t => {
    const pending = Promise.withResolvers();
    const h = setup(t, () => pending.promise);
    await h.command('connect local/one');
    await h.command(`publication A ${mode}`);
    await h.submit('start');
    assert.equal(h.requests.length, 1);
    await h.command('publication A allow');
    pending.resolve('promoted');
    await settle();
    assert.equal(h.posts.length, 1);
    await h.submit('promoted', 'extension', 'promoted', false, h.posts[0].submissionReceipt);
    assert.equal(h.requests.length, 1);
    await h.submit('next');
    assert.equal(h.requests.length, 2);
  });
}

for (const execution of ['parallel', 'sequential']) {
  test(`disabling automatic publication cannot erase the second reserved input: ${execution}`, async t => {
    const h = setup(t, ({ actor }) => `post ${actor}`);
    sessionDefaults(h.dir, 'test').save({ execution });
    await h.command('connect local/one local/two');
    await h.submit('start');
    assert.equal(h.posts.length, 2);
    for (const [i, mode] of ['deny', 'allow'].entries()) {
      for (const actor of ['A', 'B']) await h.command(`publication ${actor} ${mode}`);
      const { message, submissionReceipt } = h.posts[i];
      await h.submit(message.content, 'extension', message.content, false, submissionReceipt);
    }
    assert.equal(h.posts.length, 2);
    await h.submit('next');
    assert.equal(h.posts.length, 4);
  });
}

test('publication policy at completion applies to a call already in progress', async t => {
  const pending = Promise.withResolvers();
  const h = setup(t, () => pending.promise);
  await h.command('connect local/one');
  await h.submit('start');
  assert.equal(h.requests.length, 1);
  await h.command('publication A deny');
  pending.resolve('blocked answer');
  await settle();
  await h.command('status');
  assert.match(h.notices.at(-1), /publication denied/);
  assert.equal(h.posts.length, 0);
});

test('generated failures, pauses, restarts and duplicate inputs preserve the same routing decisions', async t => {
  for (const initial of [11, 42, 73]) {
    const traces = [];
    for (const source of ['interactive', 'extension']) {
      let seed = initial, action;
      const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const h = setup(t, () => {
        if (action === 0) throw Error('failed');
        return action === 1 && source === 'extension' ? 'identical' : silent();
      });
      await h.command('connect local/one');
      const trace = [];
      for (let i = 0; i < 16; i++) {
        action = next() % 7;
        if (action === 2) await h.command('pause A');
        if (action === 3) await h.command('resume A');
        if (action === 4) await reload(h);
        const text = action === 5 ? '@A answer' : 'identical';
        const before = h.requests.length;
        await h.submit(text, source, text, action === 6);
        trace.push(h.requests.slice(before).map(r => r.messages));
      }
      traces.push(trace);
    }
    assert.ok(traces[0].flat().length > 0);
    assert.deepEqual(traces[1], traces[0], `seed ${initial}`);
  }
});

test('consecutive side rounds apply equally to both sources', async t => {
  const results = [];
  for (const source of ['interactive', 'extension']) {
    const h = consecutive(t, 3, silent);
    await h.command('connect local/one');
    await h.submit('start');
    await h.submit('same', source);
    assert.equal(h.requests.length, 2);
    await h.submit('new input');
    results.push(h.requests.map(r => r.messages));
  }
  assert.equal(results[0].length, 3);
  assert.deepEqual(results[1], results[0]);
});

for (const source of ['interactive', 'extension']) {
  test(`direct addressing and concurrent preflights use the same rules: ${source}`, async t => {
    const h = consecutive(t, 3, silent);
    await h.command('connect local/one');
    const send = text => h.fire('input', { source, text }).action;
    assert.equal(send('@A respond'), 'handled');
    await settle();
    assert.equal(h.requests[0].messages[0].text, '@A respond');
    assert.equal(send('@A next'), 'handled');
    await settle();
    assert.equal(h.requests[1].messages[0].text, '@A next');
    assert.equal(send('first'), 'continue');
    assert.equal(send('second'), 'continue');
    h.fire('before_agent_start', { messageType: 'user', prompt: 'first' });
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [] } });
    await h.fire('agent_settled');
    await settle();
    assert.deepEqual(h.requests[2].messages, [{ author: 'O', text: 'first' }]);
  });
}

for (const outcome of ['failed', 'denied', 'draft', 'automatic']) {
  test(`${outcome}: the automatic limit applies to unrelated inputs, not to a pending response`, async t => {
    let calls = 0;
    const h = setup(t, () => {
      if (++calls > 1) return silent();
      if (outcome === 'failed') throw Error('provider unavailable');
      return 'original answer';
    });
    await h.command('connect local/one');
    if (outcome === 'draft') await h.command('publication A approve');
    if (outcome === 'denied') await h.command('publication A deny');
    await h.submit('question');
    await h.submit('another question');
    await h.submit('@A direct question');
    const limited = outcome === 'automatic' || outcome === 'failed';
    assert.deepEqual(h.mainInputs, ['question', 'another question']);
    assert.deepEqual(h.requests.map(r => r.messages[0].text), limited
      ? ['question', '@A direct question'] : ['question', 'another question', '@A direct question']);
    if (outcome === 'automatic') {
      assert.deepEqual(h.posts.filter(p => p.message.role === 'user').map(p => p.message.content), ['original answer']);
      await h.submit('original answer', 'extension');
      assert.equal(calls, 2);
      await h.submit('original answer', 'interactive');
      assert.equal(calls, 3);
      assert.deepEqual(h.mainInputs.slice(2), ['original answer', 'original answer']);
    }
  });
}

for (const order of ['custom', 'recent first', 'recent last']) {
  test(`compaction editor composition: ${order}`, async t => {
    const h = setup(t, () => '/participants disconnect');
    const history = [], controls = [], ranked = [], observed = [];
    let callback;
    const editor = { setText() {}, addToHistory(text) { history.push(text); },
      get onSubmit() { return callback; },
      set onSubmit(fn) { callback = fn && (text => { observed.push(text); return fn(text); }); } };
    const recent = () => trackSubmissions(editor, name => ranked.push(name));
    h.ui.getEditorComponent = () => () => order === 'recent first' ? recent() : editor;
    h.ui.setEditorComponent = factory => {
      factory();
      if (order === 'recent last') recent();
      editor.onSubmit = text => controls.push(text);
    };
    await h.fire('session_start', { reason: 'startup' });
    await h.command('connect local/one');
    await h.fire('session_before_compact', { reason: 'threshold', preparation: {} });
    editor.onSubmit('/snippet sample');
    editor.onSubmit('/participants status');
    await h.submit('question');
    editor.onSubmit('/snippet sample');
    assert.deepEqual(controls, ['/participants status']);
    // The recent editor excludes /snippet from recall, not from submission.
    assert.deepEqual(history, order === 'custom' ? ['/snippet sample', '/snippet sample'] : []);
    assert.deepEqual(observed, ['/snippet sample', '/participants status', '/snippet sample']);
    if (order !== 'custom') assert.deepEqual(ranked, ['snippet', 'participants', 'snippet']);
    assert.equal(h.posts.length, 0);
    await h.fire('session_compact', { reason: 'threshold' });
    await settle();
    assert.deepEqual(h.posts.map(p => p.message.content), ['/snippet sample', '/participants disconnect', '/snippet sample']);
    assert.ok(h.posts.every(p => p.options.deliverAs === 'steer' && !p.options.expandPromptTemplates));
  });
}

for (const end of ['disconnect', 'replace session', 'navigate before drain']) {
  test(`identical editor and participant inputs after compaction: ${end}`, async t => {
    const h = setup(t, () => 'same input');
    const editor = { setText() {} };
    h.ui.getEditorComponent = () => () => editor;
    h.ui.setEditorComponent = factory => { factory(); editor.onSubmit = () => assert.fail('unexpected local dispatch'); };
    await h.fire('session_start', { reason: 'startup' });
    await h.command('connect local/one');
    h.fire('session_before_compact', { reason: 'manual', preparation: {} });
    editor.onSubmit('same input');
    editor.onSubmit('boundary');
    await h.submit('ask A');
    assert.equal(h.posts.length, 0);
    // The controller has stopped, but the scheduled drain has not run yet.
    h.fire('session_compact_failed', { reason: 'manual', aborted: true });
    if (end === 'disconnect') await h.command('disconnect');
    if (end === 'replace session') {
      await h.fire('session_shutdown', { reason: 'switch' });
      h.ctx.sessionManager.getSessionId = () => 'replacement';
      await h.fire('session_start', { reason: 'switch' });
    }
    if (end === 'navigate before drain') {
      const attempt = await h.fire('session_before_tree', { preparation: { entriesToSummarize: [] } });
      if (!attempt?.cancel) {
        await h.fire('session_tree', { oldLeafId: 'old', newLeafId: 'new' });
        await settle();
        assert.deepEqual(h.posts.map(p => p.message.content), [], 'old input reached the new branch');
      }
      assert.equal(attempt?.cancel, true, 'keep accepted input on its original branch');
      assert.match(h.notices.at(-1), /wait.*input/i);
    }
    await settle();
    const expected = end === 'replace session' ? [] : ['same input', 'boundary'];
    if (end === 'navigate before drain') {
      expected.push('same input');
      assert.ok(!(await h.fire('session_before_tree', { preparation: { entriesToSummarize: [] } }))?.cancel);
    }
    assert.deepEqual(h.posts.map(p => p.message.content), expected);
  });
}

for (const end of ['disconnect', 'session_shutdown', 'session_tree']) {
  test(`held participant input cannot cross ${end}`, async t => {
    const h = setup(t, () => 'old publication');
    await h.command('connect local/one');
    await h.fire('session_before_compact', { reason: 'overflow', preparation: {} });
    await h.submit('old question');
    assert.equal(h.requests.length, 1);
    assert.equal(h.posts.length, 0);
    if (end === 'disconnect') await h.command('disconnect');
    else await h.fire(end);
    await h.fire('session_compact_failed', { reason: 'overflow', aborted: true });
    await settle();
    assert.equal(h.posts.length, 0);
  });
}

for (const reason of ['manual', 'threshold', 'overflow']) {
  test(`${reason}: merge confirmed editor inputs and publications on cancellation`, async t => {
    const h = setup(t, () => 'middle');
    await h.command('connect local/one');
    const editor = { setText() {} }, controls = [];
    h.ui.getEditorComponent = () => () => editor;
    h.ui.setEditorComponent = factory => { factory(); editor.onSubmit = text => controls.push(text); };
    await h.fire('session_start', { reason: 'resume' });
    h.fire('session_before_compact', { reason, preparation: {} });
    editor.onSubmit('before');
    editor.onSubmit('!operator control');
    await h.submit('start');
    editor.onSubmit('after');
    assert.deepEqual(controls, ['!operator control']);
    h.fire('session_compact_failed', { reason, aborted: true });
    await settle();
    assert.deepEqual(h.posts.map(p => p.message.content), ['before', 'middle', 'after']);
    assert.ok(h.posts.every(p => p.options.expandPromptTemplates === false));
  });
}

for (const end of ['disconnect', 'session_tree', 'session_shutdown', 'cancel compaction']) {
  test(`native manual compaction guard: ${end}`, async t => {
    const h = setup(t, () => '/participants disconnect');
    h.ui.queueCompactionLiteral = () => assert.fail('must use sendUserMessage');
    await h.command('connect local/one');
    await h.fire('session_before_compact', { reason: 'manual', preparation: {} });
    await h.submit('start');
    assert.equal(h.posts.length, 1);
    const [{ message, options }] = h.posts;
    assert.equal(message.content, '/participants disconnect');
    assert.equal(options.expandPromptTemplates, false);
    assert.equal(options.deliverAs, 'steer');
    assert.equal(options.compactionCurrent(), true);
    if (end === 'disconnect') await h.command('disconnect');
    else if (end === 'cancel compaction') await h.fire('session_compact_failed', { aborted: true });
    else await h.fire(end);
    await settle();
    assert.equal(options.compactionCurrent(), end === 'cancel compaction');
    assert.equal(h.posts.length, 1, 'no second drain from the local buffer');
  });
}

test('a late publication waits for idle and cannot cross a second compaction or queue replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setup(t, () => 'late post');
  await h.command('connect local/one');
  h.ctx.isIdle = () => false;
  await h.fire('session_before_compact', { preparation: {} });
  await h.fire('session_compact', { reason: 'manual' });
  await settle();
  await h.submit('start');
  t.mock.timers.tick(500);
  assert.equal(h.requests.length, 1);
  assert.equal(h.posts.length, 0);
  await h.fire('session_before_compact', { preparation: {} });
  h.ctx.isIdle = () => true;
  t.mock.timers.tick(500);
  assert.equal(h.posts.length, 0);
  h.ctx.isIdle = () => false;
  await h.fire('session_compact_failed', { aborted: true });
  await settle();
  await h.fire('session_tree');
  h.ctx.isIdle = () => true;
  t.mock.timers.tick(500);
  assert.equal(h.posts.length, 0);
});

for (const stock of [true, false]) test(`Pi waits for the last compaction listener before draining (stock ${stock})`, { timeout: 20000 }, async t => {
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  const before = Promise.withResolvers(), queued = Promise.withResolvers();
  const retry = Promise.withResolvers(), release = Promise.withResolvers(), sent = Promise.withResolvers();
  let listenerBlocked = false, busyChecks = 0;
  async function wait(label, promise) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`Timed out waiting for ${label}`)), 3000);
      })]);
    } finally { clearTimeout(timer); }
  }
  let session, attempts = 0, requests = 0;
  const h = setup(t, () => { started.resolve(); return reply.promise; }, { stock, persistent: true, forward(method, message, options) {
    attempts++;
    const compacting = session.isCompacting;
    // Observe the SDK promise without making the extension's void send await it.
    session[method](message, options).then(() => sent.resolve({ method, compacting }), error => sent.resolve({ error }));
  } });
  await h.command('connect local/one');
  const options = { cwd: h.dir, agentDir: h.dir };
  const local = { api: 'openai-completions', apiKey: 'fake', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'test' }] };
  writeFileSync(join(h.dir, 'models.json'), JSON.stringify({ providers: { local } }));
  writeFileSync(join(h.dir, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: 'test',
    compaction: { keepRecentTokens: 100 }, retry: { enabled: false } }));
  const resourceLoader = new DefaultResourceLoader({ ...options, noExtensions: true, extensionFactories: [pi => {
    pi.on('session_before_compact', async (event, ctx) => {
      h.ctx.isIdle = () => {
        const idle = ctx.isIdle();
        if (listenerBlocked && !idle && ++busyChecks === 2) retry.resolve();
        return idle;
      };
      await h.fire('session_before_compact', event);
      before.resolve();
      await queued.promise;
      return { compaction: { summary: 'synthetic summary', tokensBefore: 3000, firstKeptEntryId: event.preparation.firstKeptEntryId } };
    });
    pi.on('session_compact', event => h.fire('session_compact', event));
  }, pi => {
    pi.on('session_compact', async () => {
      listenerBlocked = true;
      await release.promise;
      listenerBlocked = false;
    });
  }] });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(h.dir);
  for (let i = 0; i < 5; i++) sessionManager.appendMessage({ role: 'user', content: 'sample '.repeat(500), timestamp: Date.now() });
  ({ session } = await createAgentSession({ ...options, resourceLoader, sessionManager, noTools: 'all' }));
  t.after(() => session.dispose());
  session.agent.streamFunction = () => {
    requests++;
    const message = { role: 'assistant', provider: 'local', model: 'test', api: local.api, timestamp: Date.now(),
      content: [{ type: 'text', text: 'done' }], stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
        totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, result: async () => message };
  };
  // The only user input precedes compaction. Do not submit a wake-up prompt.
  await h.submit('start');
  await wait('participant request', started.promise);
  const work = session.compact();
  function waitDuringCompaction(label, event) {
    return wait(label, Promise.race([event.promise, work.then(() => assert.fail(`compaction finished before ${label}`))]));
  }
  try {
    await waitDuringCompaction('session_before_compact', before);
    assert.equal(session.isCompacting, true);
    reply.resolve('latch-probe-post');
    const deadline = performance.now() + 3000;
    while (true) {
      await new Promise(resolve => setTimeout(resolve, 10));
      await h.inspect('actor=A operation=publication');
      if (/publication #1 local-queue\b/.test(h.notices.at(-1))) break;
      assert.ok(performance.now() < deadline, 'missing local-queue event');
    }
    assert.equal(attempts, 0);
    queued.resolve();
    // Observe the initial check and a retry, not just two event-loop turns.
    await waitDuringCompaction('second busy check while the last listener is blocked', retry);
    assert.equal(session.isCompacting, true);
    assert.equal(attempts, 0);
    assert.equal(requests, 0);
  } finally {
    reply.resolve(silent()); queued.resolve(); release.resolve();
    await wait('compaction completion', work);
  }
  assert.deepEqual(await wait('post delivery', sent.promise), { method: stock ? 'sendCustomMessage' : 'sendUserMessage', compacting: false });
  await settle();
  assert.equal(attempts, 1);
  assert.equal(requests, 1);
  assert.equal(sessionManager.getBranch().filter(entry => JSON.stringify(entry).includes('latch-probe-post')).length, 1);
});

test('one publication stays active from the local queue until Pi reports its outcome', async t => {
  const outcome = Promise.withResolvers();
  const h = setup(t, () => 'post', { persistent: true, submissionOutcome: () => outcome.promise });
  const events = [];
  for (const phase of ['start', 'end']) h.events.on(`narada:activity-${phase}`, op => {
    if (op.kind === 'publication') events.push(phase);
  });
  await h.command('connect local/one');
  await h.fire('session_before_compact', { preparation: {} });
  await h.submit('start');
  assert.equal(h.posts.length, 0);
  assert.deepEqual(events, ['start']);
  await h.fire('session_compact_failed', { aborted: true });
  await settle();
  assert.equal(h.posts.length, 1);
  assert.deepEqual(events, ['start']);
  await h.command('status');
  assert.match(h.notices.at(-1), /Publication pending · Blocks automated prompts · elapsed \d+s · Pending input IDs: 0/);
  outcome.resolve('consumed');
  await settle();
  assert.deepEqual(events, ['start', 'end']);
  await h.command('status');
  assert.match(h.notices.at(-1), /Last publication: consumed/);
  await h.inspect('actor=A operation=publication');
  const phases = h.notices.at(-1).split('\n').reverse().map(row => row.match(/publication #1 (\S+)/)[1]);
  assert.deepEqual(phases, ['started', 'local-queue', 'awaiting-outcome', 'consumed']);
});

test('queue replacement ends tracking once and does not infer consumption', async t => {
  const outcome = Promise.withResolvers();
  const h = setup(t, () => 'post', { persistent: true, submissionOutcome: () => outcome.promise });
  await h.command('connect local/one');
  await h.submit('start');
  await h.fire('session_tree');
  outcome.resolve('consumed');
  await settle();
  await h.inspect('actor=A operation=publication');
  const history = h.notices.at(-1);
  assert.match(history, /publication #1 cancelled Blocking/);
  assert.equal(history.split('\n').length, 3);
  assert.doesNotMatch(history, /consumed|complete/);
});

for (const result of ['handled', 'withdrawn', 'rejected', 'replaced', 'unknown-value', 'promise-error']) {
  test(`publication result ${result} is not consumption`, async t => {
    const h = setup(t, () => 'post', { persistent: true, submissionOutcome: () => result === 'promise-error'
      ? Promise.reject(Error('secret-error')) : Promise.resolve(result) });
    await h.command('connect local/one');
    await h.submit('start');
    await settle();
    await h.inspect('actor=A operation=publication');
    const history = h.notices.at(-1);
    const expected = ['unknown-value', 'promise-error'].includes(result) ? 'tracking-ended' : result;
    assert.ok(history.includes(`publication #1 ${expected} Blocking`), history);
    assert.doesNotMatch(history, /consumed|complete|unknown-value|secret-error/);
  });
}

test('a rejected queued publication cannot block the next item or change its mode', async t => {
  const h = setup(t, r => `post ${r.actor}`, { persistent: true, beforeSend(text) {
    if (text === 'post A') throw Error('not accepted');
  } });
  await h.command('connect local/one local/two');
  await h.fire('session_before_compact', { preparation: {} });
  await h.submit('start');
  await h.fire('session_compact_failed', { aborted: true });
  await settle();
  assert.deepEqual(h.posts.map(p => p.message.content), ['post B']);
  assert.deepEqual(h.posts[0].options, { deliverAs: 'steer', expandPromptTemplates: false });
  assert.match(h.notices.join(' '), /rejected a queued input/);
  await h.inspect('operation=publication');
  assert.match(h.notices.at(-1), /A publication #1 failed Blocking/);
  assert.match(h.notices.at(-1), /B publication #1 tracking-ended Blocking/);
  assert.doesNotMatch(h.notices.at(-1), /consumed|complete/);
  assert.ok(!(await h.fire('session_before_tree', { preparation: { entriesToSummarize: [] } }))?.cancel);
});

test('failure of compaction releases held publications in order', async t => {
  const h = setup(t, r => r.newOperatorIndexes.length ? `post ${r.actor}` : silent());
  await h.command('connect local/one local/two');
  await h.fire('session_before_compact', { preparation: {} });
  await h.submit('start');
  assert.equal(h.posts.length, 0);
  await h.fire('session_compact_failed', { aborted: true });
  await settle();
  assert.deepEqual(h.posts.map(p => p.message.content), ['post A', 'post B']);
});

test('interleaving: consume A while B has not started', async t => {
  let first;
  const h = setup(t, ({ actor }) => `post ${actor}`, { beforeSend(text) {
    if (!first) first = h.submit(text, 'extension');
  } });
  await h.command('connect local/one local/two');
  await h.submit('start');
  await first;
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.mainInputs, ['start', 'post A']);
  const b = h.posts[1];
  await h.submit(b.message.content, 'extension', b.message.content, false, b.submissionReceipt);
  assert.deepEqual(h.requests.map(r => r.actor), ['A', 'B']);
});

for (const execution of ['sequential', 'parallel']) {
  test(`preflight cannot reserve an extra round before delivery: ${execution}`, async t => {
    const gate = Promise.withResolvers();
    const h = setup(t, () => gate.promise);
    sessionDefaults(h.dir, 'test').save({ execution, trigger: 'on', followUps: 2 });
    await h.command('connect local/one local/two');
    await h.submit('start');
    await h.submit('already queued');
    await h.submit('past the limit');
    gate.resolve(silent());
    for (let i = 0; i < 4; i++) await settle();
    assert.deepEqual(h.requests.map(r => r.messages[0].text), ['start', 'start', 'already queued', 'already queued']);
  });
}

test('a silent round ends the displayed exchange but does not refund calls', async t => {
  const replies = ['first', silent(), 'new reply', 'last'];
  const h = consecutive(t, 4, () => replies.shift());
  await h.command('connect local/one');
  await h.submit('start');
  assert.match(h.ui.round, /Round 1 complete.*3 automatic side rounds available/);
  assert.doesNotMatch(h.ui.round, /No extra side round/);
  await h.submit('first', 'extension');
  assert.match(h.ui.round, /Round 2 complete.*All participants silent/);
  await h.submit('new question', 'extension');
  assert.match(h.ui.round, /Round 1 complete.*1 automatic side round available/);
  await h.submit('new reply', 'extension');
  assert.match(h.ui.round, /Round 2 complete.*Auto-reply limit reached/);
  await h.submit('last', 'extension');
  assert.equal(h.requests.length, 4);
  assert.match(h.ui.round, /Exchange complete.*limit reached/);
});

test('cancellation and pause clear stale reply chains without clearing the safety budget', async t => {
  const h = consecutive(t, 3, () => 'reply');
  await h.command('connect local/one');
  await h.submit('start');
  await h.submit('reply', 'extension', 'reply', true);
  assert.equal(h.ui.round, undefined);
  await h.submit('retry', 'extension');
  assert.match(h.ui.round, /Round 1 complete.*1 automatic side round available/);
  await h.command('pause A');
  await h.command('resume A');
  await h.submit('after pause', 'extension');
  assert.match(h.ui.round, /Round 1 complete.*Auto-reply limit reached/);
  await h.submit('reserved');
  assert.equal(h.requests.length, 3);
});

test('new typed questions and direct addresses start at 1 without bypassing the limit', async t => {
  const h = consecutive(t, 3, () => 'reply');
  await h.command('connect local/one');
  await h.submit('first question');
  await h.submit('second question');
  assert.match(h.ui.round, /Round 1 complete.*1 automatic side round available/);
  await h.submit('@A third question');
  assert.match(h.ui.round, /Round 1 complete.*Auto-reply limit reached/);
  await h.submit('@A blocked');
  assert.equal(h.requests.length, 3);
  assert.match(h.notices.at(-1), /limit reached/);
});

test('the same side round limit applies to consecutive typed and published messages', async t => {
  const prompts = [];
  const h = setup(t, (_request, _signal, prompt) => { prompts.push(prompt); return 'next'; });
  await h.command('connect local/one');
  await h.command('auto-reply A on');
  await h.menu('Session settings', 'Conversation', 'Auto-reply limit', 'Edit', '3');
  await h.exchange('start');
  async function reply(message, text, aborted = false, source = 'extension') {
    const post = h.posts.find(p => p.message === message);
    post.start(source);
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
    await h.fire('agent_settled', { aborted });
    await settle();
  }
  const first = h.posts[0].message;
  await reply(first, 'second', false, 'interactive');
  await reply(h.posts[1].message, 'third');
  assert.match(h.ui.round, /Round 3 complete/);
  await reply(h.posts[2].message, 'stop');
  assert.match(h.ui.round, /Exchange complete.*limit reached/);
  assert.deepEqual(h.posts.map(p => p.message.role), ['user', 'user', 'user']);
  assert.deepEqual(h.requests.slice(1).map(r => r.messages), ['second', 'third'].map(text => [{ author: 'A', text: 'next' }, { author: 'P', text } ]));
  for (const [i, request] of h.requests.entries()) {
    assert.deepEqual(request.newMainIndexes, [1]);
    assert.deepEqual(request.newOperatorIndexes, i ? [] : [0]);
    assert.match(prompts[i], /When P asks you a direct question or requests an acknowledgment, answer directly/);
    assert.match(prompts[i], /from O or P to you, call publish/);
  }
  await h.exchange('new prompt');
  await reply(h.posts.at(-1).message, 'aborted', true);
  await h.exchange('another prompt');
  await reply(h.posts.at(-1).message, '');
  await h.exchange('last prompt');
  await h.command('pause A');
  await h.command('resume A');
  const stale = h.posts.at(-1);
  assert.equal(h.fire('input', { source: 'extension', text: stale.message.content, submissionReceipt: stale.submissionReceipt }).action, 'handled');
  assert.equal(h.requests.length, 6);
  await h.exchange('fresh');
  assert.equal(h.requests.length, 7);
  assert.equal(h.requests.at(-1).messages[0].text, 'fresh');
});

for (const early of [false, true]) {
  test(`parallel requests share one snapshot and submit immediately (busy: ${early})`, async t => {
    const a = Promise.withResolvers(), b = Promise.withResolvers();
    const h = setup(t, r => r.messages[0].text === 'start' ? (r.actor === 'A' ? a : b).promise : silent());
    await h.command('connect local/one local/two');
    await h.menu('Session settings', 'Conversation', 'Participant execution', 'Parallel');
    if (early) h.ctx.isIdle = () => false;
    await h.menu('Session settings', 'Conversation', 'Auto-reply limit', 'Edit', '2');
    await h.command('auto-reply B on');
    await h.exchange('start');
    assert.deepEqual(h.requests.map(r => r.actor), ['A', 'B']);
    assert.deepEqual(h.requests[0].messages, h.requests[1].messages);
    assert.match(h.ui.round, /A .*running.*B .*running/);
    b.resolve('from B');
    await settle();
    assert.match(h.ui.round, /A .*running.*B replied/);
    assert.equal(h.posts.length, 1);
    a.resolve('from A');
    await settle();
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.posts.map(p => p.message.content), ['from B', 'from A']);
    h.posts[0].start();
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'next' }] } });
    await h.fire('agent_settled');
    await settle();
    assert.deepEqual(h.requests.slice(2).map(r => r.actor), ['B'], 'B cannot enable A');
    for (const r of h.requests.slice(2)) {
      assert.deepEqual(r.messages, [{ author: 'B', text: 'from B' }, { author: 'P', text: 'next' }]);
      assert.deepEqual(r.newOperatorIndexes, []);
    }
  });
}

test('an echoed internal turn boundary is silent, not a publication', async t => {
  const h = setup(t, () => 'Turn complete.');
  await h.command('connect local/one local/two');
  await h.menu('B (', 'Settings', 'Conversation', 'Public response', 'Plain text');
  await h.exchange('check');
  assert.equal(h.posts.length, 0);
});

test('pause withdraws only that author’s queued post, even with identical text', async t => {
  const withdrawn = [];
  const h = setup(t, () => 'same', { withdraw: receipt => withdrawn.push(receipt) });
  await h.command('connect local/one local/two');
  await h.exchange('check');
  assert.equal(h.posts.length, 2);
  await h.command('pause B');
  await h.command('resume B');
  assert.equal(withdrawn.length, 1);
  assert.equal(withdrawn[0], h.posts[1].submissionReceipt);
  assert.equal(h.fire('input', { source: 'extension', text: 'same', submissionReceipt: withdrawn[0] }).action, 'handled');
  h.posts[0].start();
});

test('editor Escape interrupts Main, parallel calls and their backlog but not future input', async t => {
  const editor = {}, signals = [], gate = Promise.withResolvers();
  let escapes = 0;
  const h = setup(t, (request, signal) => {
    signals.push(signal);
    return request.messages[0].text === 'start' ? gate.promise : silent();
  });
  h.ui.getEditorComponent = () => () => editor;
  h.ui.setEditorComponent = factory => { factory().onEscape = () => escapes++; };
  await h.fire('session_start', { reason: 'startup' });
  sessionDefaults(h.dir, 'test').save({ execution: 'parallel', trigger: 'on', followUps: 4 });
  await h.command('connect local/one local/two');
  await h.submit('start');
  await h.submit('backlog');
  editor.onEscape();
  assert.equal(escapes, 1);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  gate.resolve('late');
  await settle();
  assert.deepEqual(h.posts, []);
  await h.submit('next');
  assert.deepEqual(h.requests.map(r => r.messages[0].text), ['start', 'start', 'next', 'next']);
});

test('parallel follow-ups wait only for the same participant, not a slower peer', async t => {
  const slow = Promise.withResolvers(), fast = Promise.withResolvers();
  const h = setup(t, r => {
    if (r.messages[0].text === 'start') return r.actor === 'A' ? 'from A' : slow.promise;
    return r.actor === 'A' ? fast.promise : silent();
  });
  sessionDefaults(h.dir, 'test').save({ execution: 'parallel', trigger: 'on', followUps: 2 });
  await h.command('connect local/one local/two');
  await h.submit('start');
  h.posts[0].start();
  h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Main answer' }] } });
  await h.fire('agent_settled');
  await settle();
  assert.deepEqual(h.requests.map(r => r.actor), ['A', 'B', 'A']);
  assert.match(h.ui.round, /Round 1.*B .*running.*\n.*Round 2.*A .*running/);
  slow.resolve(silent());
  await settle();
  assert.deepEqual(h.requests.map(r => r.actor), ['A', 'B', 'A', 'B']);
  for (const r of h.requests.slice(2)) assert.deepEqual(r.messages, [
    { author: 'A', text: 'from A' }, { author: 'P', text: 'Main answer' },
  ]);
  fast.resolve('second');
  await settle();
  assert.match(h.ui.round, /Round 2 complete.*limit reached/);
  assert.doesNotMatch(h.ui.round, /Round 1/);
  for (let i = 0; i < 3; i++) await h.submit('reserved');
  assert.equal(h.requests.length, 4);
});

for (const pause of [false, true]) test(`parallel backlog preserves order and respects pause: ${pause}`, async t => {
  const slow = Promise.withResolvers();
  const h = setup(t, r => r.actor === 'B' && r.messages[0].text === 'one' ? slow.promise : silent());
  sessionDefaults(h.dir, 'test').save({ execution: 'parallel', trigger: 'on', followUps: 3 });
  await h.command('connect local/one local/two');
  const inputs = actor => h.requests.filter(r => r.actor === actor).map(r => r.messages[0].text);
  for (const prompt of ['one', 'two', 'three']) await h.submit(prompt);
  assert.deepEqual(inputs('A'), ['one', 'two', 'three']);
  assert.deepEqual(inputs('B'), ['one']);
  if (pause) {
    await h.command('pause B');
    await h.command('resume B');
  }
  slow.resolve(silent());
  for (let i = 0; i < 3; i++) await settle();
  assert.deepEqual(inputs('B'), pause ? ['one'] : ['one', 'two', 'three']);
  assert.doesNotMatch(h.ui.round, /running|queued/);
});

test('pausing each participant cancels parallel requests; a side-turn cap still applies', async t => {
  const signals = [];
  const h = consecutive(t, 2, (_r, signal) => { signals.push(signal); return new Promise(() => {}); });
  await h.command('connect local/one local/two');
  await h.menu('Session settings', 'Conversation', 'Participant execution', 'Parallel');
  await h.exchange('start');
  await h.command('pause A');
  await h.command('pause B');
  await settle();
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(h.ui.round, undefined);
  await h.menu('Session settings', 'Conversation', 'Side turns', 'Edit', '1');
  await h.command('resume A');
  await h.command('resume B');
  await h.exchange('again');
  assert.equal(signals.length, 3);
  await h.command('pause ' + h.requests.at(-1).actor);
});

test('individual pause cancels only the selected turn and skips input started during pause', async t => {
  const signals = new Map();
  const h = consecutive(t, 2, (r, signal) => {
    signals.set(r.actor, signal);
    return new Promise(() => {});
  });
  await h.command('connect local/one local/two');
  await h.menu('Session settings', 'Conversation', 'Participant execution', 'Parallel');
  await h.exchange('start');
  await h.menu('A (', 'Pause participant');
  assert.ok(signals.get('A').aborted);
  assert.ok(!signals.get('B').aborted);
  await h.command('pause B');
  await h.command('resume B');
  await h.fire('input', { source: 'interactive', text: 'during pause' });
  await h.fire('before_agent_start', { prompt: 'during pause' });
  await h.menu('A (', 'Resume participant');
  await h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'late' }] } });
  await h.fire('agent_settled', { aborted: false });
  await settle();
  assert.deepEqual(h.requests.slice(2).map(r => r.actor), ['B']);
  await h.command('pause B');
});

test('individual pause survives a roster edit and restart without replay', async t => {
  const first = consecutive(t, 2, silent);
  await first.command('connect local/one local/two');
  await first.command('pause B');
  await first.command('remove A');
  await first.command('add local/one');
  await first.command('pause A');
  await first.fire('session_shutdown', { reason: 'quit' });
  const h = setup(t, silent, { dir: first.dir });
  await h.fire('session_start', { reason: 'startup' });
  await h.command('resume');
  assert.match(h.notices.at(-1), /Select one participant/);
  await h.exchange('both paused');
  assert.equal(h.requests.length, 0);
  await h.command('resume A');
  await h.command('pause');
  assert.match(h.notices.at(-1), /Select one participant/);
  await h.exchange('only A');
  assert.deepEqual(h.requests.map(r => r.actor), ['A']);
  await h.dm('B');
  assert.match(h.notices.at(-1), /paused/);
  assert.equal((await h.fire('input', { source: 'interactive', text: '@B hello' })).action, 'handled');
  await h.command('resume B');
  await h.exchange('both');
  assert.deepEqual(h.requests.slice(1).map(r => r.actor).sort(), ['A', 'B']);
  assert.doesNotMatch(JSON.stringify(h.requests.slice(1)), /both paused|only A|@B hello/);
  await h.command('disconnect');
});

test('permissions grid edits the same settings and bulk actions do not relax blocked publication', async t => {
  const h = setup(t, silent);
  h.tools().push('read');
  await h.command('connect local/one local/two');
  await h.command('publication B deny');
  const screens = await h.menu('Permissions', [0, 0], 'On', [0, 1], 'On demand', [1, 1], 'On', [1, 0], 'View participant configuration: Off', 'Back');
  assert.match(screens[0].title, /A · Files: Off/);
  assert.ok(screens[0].narrow.every(line => line.replace(/\x1b\[[0-9;]*m/g, '').length <= 42), JSON.stringify(screens[0].narrow));
  assert.match(await h.manage('status'), /File access: on.*Share tool results: on demand/s);
  await h.menu('Permissions', [3, 0], [1, 0], [1, 0], [1, 0]);
  await reload(h);
  assert.match(await h.manage('status'), /A .*approve; File access: off; Share tool results: off.*B .*deny/s);
  await h.menu('B (', 'Main auto-reply: Off');
});

test('session controls and participant defaults reset independently; settings groups match', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  const defaults = await h.menu('Default settings', 'Back');
  const participant = await h.menu('A (', 'Settings', 'Back');
  assert.deepEqual(defaults[0].items, participant[1].items);
  await h.menu('A (', 'Settings', 'Resource limits', 'Output tokens per call: 4000 [Inherited]', 'Back',
    'Public timeout (seconds): 600 [Inherited]', 'Back', 'Private timeout (seconds): 120 [Inherited]', 'Back');
  await h.menu('Session settings', 'Conversation', 'Side turns', 'Edit', '4');
  await h.menu('Default settings', 'Compaction', 'Compact on threshold', 'Edit', '77');
  await h.menu('A (', 'Settings', 'Compaction', 'Compact on threshold: 77% [Inherited]', 'Back');
  await h.menu('Session settings', 'Reset settings');
  assert.deepEqual(sessionDefaults(h.dir, 'test').values, { compactThreshold: 77 });
});

test('round status distinguishes failed requests and drafts from silence', async t => {
  const h = setup(t, r => {
    if (r.actor === 'A') throw Error('provider failed');
    return 'for review';
  });
  await h.command('connect local/one local/two');
  await h.command('publication B approve');
  await h.exchange('start');
  assert.match(h.ui.round, /Round 1 complete.*A failed.*B draft pending/);
  assert.deepEqual(h.posts, []);
});

test('completed round and normal replies use plain text with muted token counts', async t => {
  const h = setup(t, silent);
  h.ctx.modelRegistry.complete = async () => ({ stopReason: 'toolUse', content: [call('publish', { text: 'answer' })],
    usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 319, reasoning: 43 } });
  await h.command('connect local/one local/two');
  await h.exchange('question');
  assert.ok(h.ui.round.startsWith('Round 1 complete · '));
  assert.doesNotMatch(h.ui.round, /<success>/);
  for (const actor of ['A', 'B']) assert.ok(h.ui.round.includes(`${actor} replied<muted> [319/4000 out] · Thinking: 43 · Reply/tools: 276</muted>`), h.ui.round);
});

test('round widget tracks the live queue, silence and disconnect', async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const h = setup(t, r => r.actor === 'A' ? first.promise : second.promise);
  await h.command('connect local/one local/two');
  await h.exchange('wait');
  assert.match(h.ui.round, /Round 1.*A .*running.*B queued/);
  first.resolve(silent());
  await settle();
  assert.match(h.ui.round, /A silent.*B .*running/);
  assert.doesNotMatch(h.ui.round, /complete/);
  second.resolve(silent());
  await settle();
  assert.match(h.ui.round, /Round 1 complete.*All participants silent.*No extra side round/);
  assert.deepEqual(h.posts, []);
  await h.exchange('unrelated Main-only input');
  assert.equal(h.requests.length, 2);
  assert.equal(h.ui.round, undefined);
  await h.command('disconnect');
  assert.equal(h.ui.round, undefined);
});

test('hide the round while all participants are paused and show the next active round', async t => {
  const h = setup(t, async () => silent());
  await h.command('connect local/one local/two');
  await h.exchange('first');
  await settle();
  await h.command('pause A');
  assert.match(h.ui.round, /complete/);
  await h.command('pause B');
  assert.equal(h.ui.round, undefined);
  await h.exchange('while paused');
  await settle();
  assert.equal(h.ui.round, undefined);
  await h.command('resume B');
  // The first round charged two automatic calls. The second Main-only turn
  // must not bring back the previous round's silence report.
  await h.exchange('second reserved turn');
  assert.equal(h.requests.length, 2);
  assert.equal(h.ui.round, undefined);
  await h.exchange('next');
  await settle();
  assert.equal(h.requests.length, 3);
  assert.match(h.ui.round, /Round 1 complete.*All participants silent/);
});

test('pause cancels the active request without reporting a silent round', async t => {
  const pending = Promise.withResolvers();
  const h = setup(t, () => pending.promise);
  await h.command('connect local/one');
  await h.exchange('wait');
  await h.command('pause A');
  await settle();
  assert.equal(h.ui.round, undefined);
  pending.resolve(silent());
  await settle();
  assert.equal(h.ui.round, undefined);
});

for (const busy of [false, true]) {
  test(`a silent second participant never delays native input (busy: ${busy})`, async t => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const h = setup(t, r => r.actor === 'A' ? 'first' : pending);
    await h.command('connect local/one local/two');
    await h.command('auto-reply A on');
    h.ctx.isIdle = () => !busy;
    await h.exchange('start');
    assert.equal(h.requests[1].actor, 'B');
    assert.equal(h.posts.length, 1);
    finish(silent());
    await settle();
    assert.deepEqual(h.posts.map(p => p.message.content), ['first']);
  });
}

test('legacy bylines are removed only from matching participant envelopes', t => {
  const h = setup(t, silent);
  const text = 'A (local/one): quoted text';
  const old = { role: 'custom', customType: 'participant', details: { actor: 'A' }, timestamp: 1 };
  const messages = [
    { ...old, content: `A (local/one): ${text}` },
    { ...old, content: `Astra-B [A] (local/org/model): ${text}` },
    { ...old, content: text, details: { actor: 'A', label: 'A (local/one)' } },
    { role: 'user', content: text, timestamp: 1 },
    { ...old, content: text, details: { actor: 'B' } },
  ];
  const result = h.fire('context', { messages: structuredClone(messages) });
  assert.ok(result.messages.every(m => m.role === 'user' && !('details' in m)));
  assert.deepEqual(result.messages.map(m => typeof m.content === 'string' ? m.content : m.content[0].text), Array(5).fill(text));
  assert.equal(h.fire('context', { messages: result.messages }), undefined);
  const preparation = { messagesToSummarize: structuredClone(messages), turnPrefixMessages: structuredClone(messages) };
  h.fire('session_before_compact', { preparation });
  assert.deepEqual(preparation.messagesToSummarize, result.messages);
  assert.deepEqual(preparation.turnPrefixMessages, result.messages);
  const entry = { type: 'custom_message', customType: 'participant', content: messages[1].content, details: old.details };
  const tree = { entriesToSummarize: [entry] };
  h.fire('session_before_tree', { preparation: tree });
  assert.equal(tree.entriesToSummarize[0].content, text);
  assert.equal(entry.content, messages[1].content);
});

for (const trigger of [false, true]) {
  test(`Main sees the same user text after publication, reload and summary serialization (trigger: ${trigger})`, async t => {
    const text = 'A (local/one): quoted text\n    keep  this indentation';
    const h = setup(t, () => text);
    await h.command('connect local/one');
    await h.command('name A Luna');
    await h.command('management on');
    if (trigger) await h.command('auto-reply A on');
    const status = await h.manage('status');
    await h.exchange('start');
    const [{ message, options }] = h.posts;
    assert.deepEqual(options, { deliverAs: 'steer', expandPromptTemplates: false });
    assert.deepEqual(message, { role: 'user', content: text });
    const session = SessionManager.inMemory();
    const byline = h.entries.find(e => e.customType === 'narada:participant-publication-v1');
    assert.deepEqual(byline.data, { actor: 'A', nickname: 'Luna' });
    session.appendCustomEntry(byline.customType, byline.data);
    session.appendMessage({ role: message.role, content: [{ type: 'text', text: message.content }], timestamp: 123 });
    const resumed = session.buildSessionContext().messages;
    const timestamp = resumed[0].timestamp;
    const expected = [{ role: 'user', content: [{ type: 'text', text }], timestamp }];
    assert.deepEqual(convertToLlm(resumed), expected);
    assert.equal(serializeConversation(convertToLlm(resumed)), serializeConversation(expected));
    assert.equal(await h.manage('status'), status);
    const render = h.renderers.get(byline.customType);
    const restored = session.getBranch().find(e => e.customType === byline.customType);
    const component = render(restored, {}, h.ui.theme);
    const heading = stripVTControlCharacters(component.render(80)[0]);
    assert.match(heading, /^━━ Published by \[A\] Luna ━+$/);
    assert.equal(heading.length, 80);
    assert.equal(stripVTControlCharacters(component.render(8)[0]), '[A] Luna');
    assert.equal(stripVTControlCharacters(component.render(3)[0]), '[A]');
    assert.equal(stripVTControlCharacters(component.render(1)[0]), 'A');
    if (process.env.NO_COLOR === undefined) {
      const colors = [...'ABCDEFGHIJ'].map(actor => render({ data: { actor } }, {}, h.ui.theme).render(80)[0].split('━━')[0]);
      assert.equal(new Set(colors).size, 10);
    }
    assert.equal(render({ data: { actor: 'O' } }, {}, h.ui.theme), undefined);
    assert.ok(!h.notices.some(s => s.includes(text)));
  });
}

test('a public post cannot invoke an operator command or add routing details', async t => {
  const h = setup(t, () => '/participants disconnect');
  await h.command('connect local/one');
  await h.exchange('test');
  assert.deepEqual(h.posts[0].message, { role: 'user', content: '/participants disconnect' });
  assert.deepEqual(h.posts[0].options, { deliverAs: 'steer', expandPromptTemplates: false });
});

test('old connections require consent before native submission', async t => {
  const h = setup(t, () => 'reply');
  await h.command('connect local/one');
  const path = join(h.dir, readdirSync(h.dir).find(f => f.endsWith('.connection.json')));
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.nativeSubmission, true);
  delete saved.nativeSubmission;
  await h.fire('session_shutdown');
  writeFileSync(path, JSON.stringify(saved));
  h.reject();
  await h.fire('session_start', { reason: 'resume' });
  await h.exchange('not authorized');
  assert.equal(h.posts.length, 0);
  assert.match(h.prompts.at(-1)[1], /paid turn/);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), saved);
});

test('saved file grants need consent before posts can trigger reads', async t => {
  const h = setup(t, silent);
  h.tools().push('read');
  await h.command('connect local/one');
  await h.menu('A (', 'File access: Off', 'On');
  await h.fire('session_shutdown');
  const path = join(h.dir, readdirSync(h.dir).find(f => f.endsWith('.connection.json')));
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.members[0].fileAccess, true);
  assert.equal(saved.publicReads, true);
  delete saved.publicReads;
  writeFileSync(path, JSON.stringify(saved));
  h.reject();
  await h.fire('session_start', { reason: 'resume' });
  assert.match(h.prompts.at(-1)[1], /participant post can trigger a file read/);
  await h.exchange('not authorized');
  assert.equal(h.requests.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), saved);
});

test('every published post is native input regardless of side continuation settings', async t => {
  const h = setup(t, r => r.newOperatorIndexes.length ? r.actor : silent());
  await h.command('connect local/one local/two');
  await h.command('auto-reply A on');
  await h.exchange('start');
  assert.deepEqual(h.posts.map(p => p.message), [{ role: 'user', content: 'A' }, { role: 'user', content: 'B' }]);
});

test('published and approved posts use native input even when Main is busy', async t => {
  const h = setup(t, r => r.newOperatorIndexes.length ? 'flag' : silent());
  await h.command('connect local/one local/two');
  await h.menu('Default settings', 'Conversation', 'Main auto-reply', 'On');
  // First, second, busy, direct and denied each need a delivery opportunity.
  await h.menu('Session settings', 'Conversation', 'Auto-reply limit', 'Edit', '5');
  await h.command('publication B approve');
  await h.exchange('first');
  assert.equal(h.posts[0].message.role, 'user');
  await h.menu('B (', 'Review draft', 'Publish');
  assert.equal(h.posts[1].message.role, 'user');
  await h.command('publication B allow');
  await h.exchange('second');
  assert.deepEqual(h.posts.slice(-2).map(p => p.options.deliverAs), ['steer', 'steer']);
  const count = h.requests.length;
  h.fire('before_agent_start', { messageType: 'custom' });
  h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'follow-up' }] } });
  await h.fire('agent_settled');
  await settle();
  assert.equal(h.requests.length, count);
  h.ctx.isIdle = () => false;
  const previous = h.posts.length;
  await h.exchange('busy');
  assert.equal(h.posts.length, previous + 2);
  assert.equal(h.posts.at(-1).options.deliverAs, 'steer');
  h.ctx.isIdle = () => true;
  await h.exchange('@A respond');
  assert.equal(h.posts.at(-1).message.role, 'user');
  await h.command('publication A deny');
  const before = h.posts.length;
  await h.exchange('@A denied');
  assert.equal(h.posts.length, before + 1);
  assert.equal(h.posts.at(-1).message.customType, 'operator');
});

test('public prompts follow changes to the default unless instructions are custom or cleared', async t => {
  const prompts = [];
  const h = consecutive(t, 5, (request, signal, prompt) => {
    prompts.push(prompt);
    return request.question ? 'Private reply' : silent();
  });
  await h.command('connect local/one');
  const setDefault = text => h.menu('Default settings', 'Conversation', 'Instructions', 'Edit', text);
  async function checkPrompt(expected) {
    const before = prompts.length;
    await h.exchange('Check the current task.');
    assert.equal(prompts.length, before + 1);
    assert.deepEqual(prompts.at(-1).match(/ROLE_\w+/g) ?? [], expected ? [expected] : []);
  }
  await setDefault('ROLE_FIRST');
  await h.menu('A (', 'Instructions: Inherited', 'Edit', 'ROLE_FIRST');
  await setDefault('ROLE_SECOND');
  await checkPrompt('ROLE_SECOND');
  await h.menu('A (', 'Instructions: Inherited', 'Edit', 'ROLE_CUSTOM');
  await checkPrompt('ROLE_CUSTOM');
  privateUI(h, 'Check a private task.');
  await h.dm('A');
  assert.doesNotMatch(prompts.at(-1), /ROLE_/);
  await h.menu('A (', 'Instructions: Custom', 'Clear (ignore the session default)');
  await checkPrompt();
  await setDefault('ROLE_THIRD');
  await checkPrompt();
  await h.menu('A (', 'Instructions: None', 'Use session default');
  await checkPrompt('ROLE_THIRD');
});

test('participant Instructions and delegated status show the same effective public role', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.command('management on');
  assert.match(await h.manage('status'), /Public instructions \(Inherited\):\n  No instructions\./);
  await h.menu('Default settings', 'Conversation', 'Instructions', 'Edit', 'Check scope.');
  const role = 'Keep Astra on objective.md.\nFlag errors.';
  const screens = await h.menu('A (', 'Instructions: Inherited', 'Edit', role.replace('\n', '\r\n'));
  assert.ok(screens.some(s => s.prefill === 'Check scope.'));
  assert.ok(screens.some(s => s.title.includes(`Public instructions (Custom)\n${role}`) && s.items[0] === 'Edit'));
  assert.match(h.notices.at(-1), /Updated public instructions for A/);
  const report = await h.manage('status');
  assert.match(report, /Public instructions \(Custom\):\n  Keep Astra on objective.md.\n  Flag errors\./);
  await h.command('status');
  assert.match(h.notices.at(-1), /last run: none/);
  assert.doesNotMatch(report, /last run:/);
  assert.ok(h.notices.at(-1).endsWith(report.slice(report.indexOf('Public instructions'))));
  await assert.rejects(h.manage('instructions A replace'), /Not a delegated/);
  const cancelled = await h.menu('A (', 'Instructions: Custom', 'Edit', undefined, 'Edit', '');
  assert.equal(cancelled.filter(s => s.prefill === role).length, 2);
  assert.equal(await h.manage('status'), report);
  await h.menu('A (', 'Instructions: Custom', 'Clear');
  await h.menu('Default settings', 'Conversation', 'Instructions', 'Edit', 'New default.');
  assert.match(await h.manage('status'), /Public instructions \(None\):\n  No instructions\./);
  await h.menu('A (', 'Instructions: None', 'Use session default');
  assert.match(await h.manage('status'), /Public instructions \(Inherited\):\n  New default\./);
});

test('instruction editor preserves invalid drafts and bounds the preview and viewer', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one local/two');
  await h.command('management on');
  const long = '0123456789'.repeat(400);
  const screens = await h.menu('A (', 'Instructions', 'Edit', long + '!', 'a\x1bb', long, 'View full instructions', 'Close viewer');
  assert.ok(h.notices.some(text => text.includes('cannot exceed 4,000')));
  assert.ok(h.notices.some(text => text.includes('control characters')));
  assert.ok(screens.some(s => s.prefill === long + '!'));
  assert.ok(screens.some(s => s.title.includes('4000 characters') && s.title.length < 200));
  assert.ok(screens.some(s => s.lines?.length === 22 && s.title.includes('Scroll')));
  assert.ok((await h.manage('status')).includes(`${long}\n\nB (local/two)`));
});

test('require response removes silence for B only and respects review and retry settings', async t => {
  const h = setup(t, silent);
  const calls = [];
  h.ctx.modelRegistry.complete = async (_, context) => {
    calls.push(context);
    const retry = context.systemPrompt.includes('Pi rejected');
    return { stopReason: 'toolUse', content: retry ? [call('publish', { text: 'Check the base case.' })] : silent() };
  };
  await h.command('connect local/one local/two');
  await h.menu('B (', 'Settings', 'Conversation', 'Require response', 'On');
  await h.menu('B (', 'Settings', 'Conversation', 'Invalid response', 'Retry once');
  await h.command('publication B approve');
  await h.exchange('proceed');
  assert.deepEqual(calls.map(c => c.tools.map(t => t.name)), [['publish', 'silent'], ['publish'], ['publish']]);
  assert.doesNotMatch(calls[2].systemPrompt, /silent/);
  assert.equal(h.posts.length, 0);
  await h.menu('B (', 'Review draft', 'Publish');
  assert.equal(h.posts[0].message.content, 'Check the base case.');
});

test('required plain text rejects an empty response instead of counting it as silence', async t => {
  const h = setup(t, silent);
  h.ctx.modelRegistry.complete = async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '  ' }] });
  await h.command('connect local/one');
  await h.menu('A (', 'Settings', 'Conversation', 'Public response', 'Plain text');
  await h.menu('A (', 'Settings', 'Conversation', 'Require response', 'On');
  await h.exchange('proceed');
  assert.match(h.ui.round, /failed: invalid participant action/);
  assert.equal(h.posts.length, 0);
});

test('plain text, draft capacity and format retry still use the publication policy', async t => {
  const h = setup(t, silent);
  const calls = [];
  h.ctx.modelRegistry.complete = async (_, context) => {
    calls.push(context);
    return { stopReason: 'stop', content: [{ type: 'text', text: `answer ${calls.length}` }] };
  };
  await h.command('connect local/one');
  await h.menu('A (', 'Instructions', 'Edit', 'Check evidence.');
  await h.menu('A (', 'Settings', 'Conversation', 'Invalid response', 'Retry once');
  await h.exchange('invalid');
  assert.equal(calls.length, 2);
  assert.match(calls[1].systemPrompt, /Check evidence\.[\s\S]*rejected/);
  assert.equal(h.posts.length, 0);
  await h.menu('A (', 'Settings', 'Conversation', 'Public response', 'Plain text');
  await h.menu('A (', 'Settings', 'Conversation', 'Pending drafts', 'Edit', '2');
  await h.command('publication A approve');
  for (const text of ['one', 'two', 'three']) await h.exchange(text);
  assert.deepEqual(calls.at(-1).tools, []);
  assert.equal(h.posts.length, 0);
  await h.menu('A (', 'Review draft', 'Publish');
  await h.menu('A (', 'Review draft', 'Publish');
  await h.command('review A');
  assert.match(h.notices.at(-1), /No pending draft/);
  assert.deepEqual(h.posts.map(p => p.message.content), ['answer 3', 'answer 4']);
});

test('session controls have no pause or resume action', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  let screen;
  h.ui.custom = async build => {
    const list = build({ terminal: { rows: 30 }, requestRender() {} },
      { fg: (color, text) => color === 'muted' ? `muted:${text}` : text },
      { matches: (key, action) => key === ':' + action.split('.').at(-1) }, () => {});
    list.handleInput(':down');
    list.handleInput(':down');
    screen = list.render(100).join('\n');
  };
  await h.command('');
  assert.match(screen, /──  Participant \(model\).*Publishing.*\n  ● A/);
  assert.match(screen, /── Session controls ─+\n  Add participant\n→ Disconnect all participants/);
  assert.doesNotMatch(screen, /Pause requests|Resume requests/);
});

test('narrow roster shows draft and pause counts and finds session controls by name', async () => {
  const entries = Array.from('ABCDEFGHIJ', actor => ({ actor, name: `Side [${actor}]`, label: actor,
    model: `provider/${'long-model-'.repeat(8)}${actor}`, mode: 'Automatic', drafts: 2, individuallyPaused: actor === 'A' }));
  entries.push({ label: 'Usage' });
  const state = { row: 0, query: '' };
  const ctx = { ui: { custom(build) {
    let result;
    const list = build({ terminal: { rows: 20 }, requestRender() {} }, { fg: (_, text) => text },
      { matches: (data, action) => data === ':' + action.split('.').at(-1) }, selected => { result = selected; });
    const screen = () => list.render(40).join('\n');
    assert.match(screen(), /9 active · 1 paused/);
    assert.match(screen(), /2 drafts · Automatic/);
    for (let i = 0; i < 9; i++) list.handleInput(':down');
    assert.match(screen(), /→ ● Side \[J\]/);
    list.handleInput('nomatch');
    assert.match(screen(), /No matching participants/);
    assert.doesNotMatch(screen(), /Usage/);
    list.handleInput(':confirm');
    assert.equal(result, undefined);
    for (const _ of 'nomatch') list.handleInput('\x7f');
    list.handleInput('usage');
    list.handleInput(':confirm');
    return result;
  } } };
  assert.equal((await pickParticipant(ctx, entries, state)).label, 'Usage');
});

test('limits search opens each group in its own scope and Back restores the search', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.command('name A Luna');
  for (const [query, path, field, excluded] of [
    ['limi', 'Luna [A] › Settings › Resource limits', 'Public timeout', 'Maximum participants'],
    ['DeFaUlT LIMI', 'Default settings › Resource limits', 'Public timeout', 'Maximum participants'],
    ['LiMi SESSION', 'Session settings › Resource limits', 'Maximum participants', 'Public timeout'],
  ]) {
    const screens = await h.menu(list => {
      list.handleInput(query);
      const text = list.render(120).join('\n');
      assert.ok(text.includes(path), text);
      assert.doesNotMatch(text, /Resource limits ›/);
      if (query === 'limi') assert.match(text, /File limits/);
      for (let i = 0; i < 10 && !list.render(120).includes(`→ ${path}`); i++) list.handleInput(':down');
      assert.ok(list.render(120).includes(`→ ${path}`));
      list.handleInput(':confirm');
    }, 'Back', list => {
      assert.ok(list.render(120).join('\n').includes(`Search: ${query}▏`));
      list.handleInput(':cancel');
    });
    assert.equal(screens.length, 1);
    assert.ok(screens[0].items.some(item => item.startsWith(field)));
    assert.ok(!screens[0].items.some(item => item.startsWith(excluded)));
  }
});

test('search by option value opens Participant execution without changing it', async t => {
  const h = setup(t, silent);
  const screens = await h.menu(list => {
    list.handleInput('PARALLEL');
    assert.match(list.render(100).join('\n'), /→ Session settings › Conversation › Participant execution/);
    list.handleInput(':confirm');
  }, 'Back');
  assert.match(screens[0].title, /Current: sequential/);
  assert.equal(sessionDefaults(h.dir, 'test').values.execution, undefined);
});

test('nested search filters groups, settings and choices and restores each filter on Back', async t => {
  const h = setup(t, silent);
  h.ui.onTerminalInput = () => {};
  const search = (query, selected) => list => {
    list.handleInput(query);
    assert.match(list.render(120).join('\n'), selected);
    list.handleInput(':confirm');
  };
  const back = selected => list => {
    assert.match(list.render(120).join('\n'), selected);
    list.handleInput(':cancel');
  };
  await h.menu('Session settings', search('parallel', /→ Conversation/),
    search('ExEc PAR', /→ Participant execution: Sequential/), list => {
      list.handleInput('PaRaLLeLx');
      assert.match(list.render(120).join('\n'), /No matches/);
      list.handleInput(':down');
      list.handleInput('\x7f');
      assert.match(list.render(120).join('\n'), /→ Parallel/);
      list.handleInput(':confirm');
    }, back(/Search: ExEc PAR▏[\s\S]*→ Participant execution: Parallel/),
    back(/Search: parallel▏[\s\S]*→ Conversation/));
  assert.equal(sessionDefaults(h.dir, 'test').values.execution, 'parallel');
});

test('participant search opens the selected breadcrumb and returns to the same results', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one local/two');
  await h.command('name B Luna');
  const screens = await h.menu(list => {
    list.handleInput('luna thinking');
    const text = list.render(110).join('\n');
    assert.match(text, /→ Luna \[B\] › Settings › Model settings › Thinking level/);
    assert.doesNotMatch(text, /Default settings|A › Settings/);
    list.handleInput(':confirm');
  }, 'Back', list => {
    assert.match(list.render(110).join('\n'), /Search: luna thinking/);
    list.handleInput(':cancel');
  });
  assert.match(screens[0].title, /Luna \[B\] › Settings › Model settings › Thinking level/);
  await h.menu(list => {
    list.handleInput('Luna remove');
    assert.match(list.render(100).join('\n'), /→ Luna \[B\] › Remove/);
    list.handleInput(':confirm');
  }, 'Back');
  assert.equal(h.requests.length, 0);
});

test('search opens restrictions and scoped reset and compaction confirmations directly', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.command('name A Luna');
  const search = query => list => {
    list.handleInput(query);
    list.handleInput(':confirm');
  };
  const screens = await h.menu(search('luna restrictions'), 'Back');
  assert.match(screens[0].title, /Thinking levels require/);
  h.reject();
  for (const [query, title] of [['luna reset settings', 'Reset settings?'], ['luna compact now', 'Compact now?']]) {
    const before = h.prompts.length;
    await h.menu(search(query));
    assert.equal(h.prompts.length, before + 1);
    assert.equal(h.prompts.at(-1)[0], title);
    assert.match(h.prompts.at(-1)[1], /Luna \[A\]/);
  }
  assert.equal(h.requests.length, 0);
});

test('operator and file confirmations describe both histories, cancellation and repeated blocks are safe', async t => {
  const resets = [];
  const h = setup(t, silent, { reset: (...args) => resets.push(args) });
  h.tools().push('read');
  await h.command('connect local/one');
  await h.menu('A (', 'File access', 'On');
  let accept = false;
  const warnings = [];
  h.ui.confirm = async (title, detail) => { warnings.push([title, detail]); return accept; };
  const block = () => h.menu('A (', 'Message sharing', 'Operator', 'Delivery', 'Blocked');
  await block();
  assert.match(warnings.at(-1)[1], /public and private session memory and blocks private messages/);
  await h.menu('A (', 'File access: On', 'Off');
  assert.match(warnings.at(-1)[1], /public and private session memory/);
  assert.deepEqual(resets, []);
  accept = true;
  await block();
  await block();
  assert.equal(warnings.length, 3);
  assert.deepEqual(resets.splice(0), [['A', 'all']]);
  accept = false;
  await h.menu('A (', 'File access', 'File limits', 'File reads', 'Edit', '0');
  assert.match(warnings.at(-1)[1], /clear public and private session memory for A/);
  await h.menu('A (', 'File access: On', 'File limits', 'File reads per request: 1', 'Back');
  assert.deepEqual(resets, []);
  accept = true;
  await h.menu('A (', 'Message sharing', 'Operator: Delivery blocked', 'Model context', 'Excluded');
  assert.deepEqual(resets.splice(0), [['A', 'all']]);
  await h.menu('A (', 'File access: On', 'Off');
  assert.deepEqual(resets, [['A', 'all']]);
  await h.menu('A (', 'File access: Off', 'Back');
});

test('sharing changes reset only the affected channels and allow cancellation', async t => {
  const resets = [];
  const h = setup(t, silent, { reset: (...args) => resets.push(args) });
  await h.command('connect local/one local/two');
  await h.command('publication A deny');
  await h.command('delivery deny B A');
  await h.command('delivery deny B A');
  await h.command('context A exclude P');
  await h.command('context A exclude P');
  await h.menu('A (', 'Settings', 'Context and caching', 'Share tool results', 'On');
  assert.deepEqual(resets.splice(0), Array(3).fill(['A', 'public']));
  await h.command('delivery deny O B');
  await h.command('context A exclude O');
  assert.deepEqual(resets.splice(0), [['B', 'all'], ['A', 'all']]);
  h.reject();
  await h.menu('A (', 'Message sharing', 'Tool previews', 'Delivery', 'Blocked');
  assert.match(h.prompts.at(-1)[1], /Private messages stay in memory/);
  await h.menu('A (', 'Message sharing', 'Tool previews', 'Model context', 'Excluded');
  assert.deepEqual(resets, []);
  await h.menu('A (', 'Message sharing', 'Tool previews and results: Included', 'Delivery: Allowed by default', 'Back', 'Model context: Included', 'Back');
});

test('file revocation and evidence policy changes clear only affected sessions', async t => {
  const resets = [];
  const h = setup(t, silent, { reset: actor => resets.push(actor) });
  h.tools().push('read');
  await h.command('connect local/one local/two');
  await h.menu('A (', 'Settings', 'Context and caching', 'Share tool results', 'On');
  resets.length = 0;
  await h.menu('Default settings', 'Context and caching', 'Share tool results', 'On');
  assert.deepEqual(resets.splice(0), ['B']);
  await h.menu('Default settings', 'Context and caching', 'Share tool results', 'Off');
  assert.deepEqual(resets.splice(0), ['B']);
  await h.menu('A (', 'File access: Off', 'On');
  await h.menu('A (', 'File access: On', 'Off');
  assert.deepEqual(resets.splice(0), ['A']);
  await h.menu('A (', 'File access: Off', 'On');
  h.tools().splice(h.tools().indexOf('read'), 1);
  await h.command('status');
  assert.deepEqual(resets, ['A']);
});

test('file limits and cache options never enable private provider caching or grant access', async t => {
  const h = consecutive(t, 3, silent);
  const calls = [];
  writeFileSync(join(h.dir, 'sample'), 'permitted\nnot requested');
  h.tools().push('read');
  h.ctx.modelRegistry.complete = async (_, context, options) => {
    calls.push({ options, context });
    if (context.tools.some(t => t.name === 'read')) return { stopReason: 'toolUse', content: [call('read', { path: 'sample' })] };
    return context.tools.length ? { stopReason: 'toolUse', content: silent() } : { stopReason: 'stop', content: [{ type: 'text', text: 'private' }] };
  };
  await h.command('connect local/one');
  await h.menu('A (', 'File access', 'File limits', 'File reads', 'Edit', '2');
  await h.menu('A (', 'File access', 'File limits', 'Lines per', 'Edit', '1');
  await h.menu('A (', 'Settings', 'Context and caching', 'Cache retention', 'Short');
  await h.exchange('not authorized');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cacheRetention, 'short');
  await h.menu('A (', 'File access: Off', 'On');
  await h.exchange('authorized');
  await t.waitFor(() => assert.equal(calls.length, 4));
  assert.deepEqual(calls.slice(1).map(c => c.options.cacheRetention), ['short', 'short', 'short']);
  assert.ok(calls[0].options.sessionId);
  assert.ok(calls.every(c => c.options.sessionId === calls[0].options.sessionId));
  const results = calls.at(-1).context.messages.filter(m => m.role === 'toolResult');
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.match(result.content[0].text, /permitted/);
    assert.doesNotMatch(result.content[0].text, /not requested/);
  }
  await h.menu('A (', 'Settings', 'Context and caching', 'Cache retention', 'Inherit default');
  await h.exchange('provider default');
  await t.waitFor(() => assert.equal(calls.length, 7));
  for (const c of calls.slice(-3)) {
    assert.equal(c.options.cacheRetention, undefined);
    assert.equal(c.options.sessionId, calls[0].options.sessionId);
  }
  privateUI(h, 'secret');
  await h.dm('A');
  await h.dm('A');
  for (const c of calls.slice(-6)) {
    assert.equal(c.options.cacheRetention, 'none');
    assert.equal(c.options.sessionId, undefined);
    assert.deepEqual(Object.keys(JSON.parse(c.context.messages[0].content)), ['actor', 'question']);
  }
  assert.doesNotMatch(JSON.stringify(h.entries), /secret|permitted/);
});

test('global limits and participant addressing take effect without reconnecting', async t => {
  const h = consecutive(t, 3, silent);
  await h.menu('Session settings', 'Resource limits', 'Maximum participants', 'Edit', '1');
  await h.command('connect local/one local/two');
  assert.match(h.notices.at(-1), /Maximum: 1/);
  await h.command('connect local/gpt-6-luna');
  await h.menu('Session settings', 'Resource limits', 'Maximum nickname', 'Edit', '3');
  await h.command('name A TooLong');
  assert.match(h.notices.at(-1), /up to 3/);
  await h.menu('Session settings', 'Conversation', 'Address recognition', '@slots only');
  const input = text => h.fire('input', { source: 'interactive', text }).action;
  assert.equal(input('Luna, respond'), 'continue');
  assert.equal(input('@Luna respond'), 'continue');
  assert.equal(input('@A respond'), 'handled');
  await settle();
  await h.menu('A (', 'Settings', 'Conversation', 'Direct addressing', 'Off');
  assert.equal(input('@A respond'), 'continue');
  await h.menu('A (', 'Settings', 'Reset settings');
  assert.equal(input('@A respond'), 'handled');
  await settle();
  await h.command('context A window 1');
  assert.match(h.notices.at(-1), /Use .*context A show/);
  await h.exchange('explicit');
  assert.equal(h.requests.at(-1).messages.length, 2);
  await h.command('context A exclude P');
  await h.command('context A show');
  assert.match(h.notices.at(-1), /Pi session .*new deliveries only .*excluded: P/);
});

test('model and scheduler settings control calls, order and side turn budget', async t => {
  const h = consecutive(t, 3, silent);
  const registry = h.ctx.modelRegistry;
  const available = registry.getAvailable();
  registry.getAvailable = () => available.map(m => ({ ...m, api: 'openai-codex-responses', reasoning: true, maxTokens: 300 }));
  const options = withUsage(h);
  await h.command('connect local/one local/two');
  await h.menu('A (', 'Settings', 'Model settings', 'Thinking level', 'High');
  await h.menu('Session settings', 'Conversation', 'Side turns', 'Edit', '1');
  await h.exchange('first');
  assert.equal(options.length, 1);
  assert.equal(options[0].maxTokens, 300);
  assert.equal(options[0].reasoningEffort, 'high');
  await h.menu('Session settings', 'Conversation', 'Scheduling priority', 'List order');
  await h.exchange('second');
  assert.deepEqual(h.requests.map(r => r.actor), ['A', 'A']);
  await h.menu('Session settings', 'Conversation', 'Scheduling priority', 'Least recently served');
  await h.exchange('third');
  assert.equal(h.requests.at(-1).actor, 'B');
  assert.equal(options.at(-1).reasoningEffort, undefined);
});

test('timeout and render limits are validated, and declined opt-ins do not change defaults', async t => {
  const h = setup(t, silent);
  for (const [label, value] of [['Public timeout', '9'], ['Private timeout', '13'], ['Render wait', '0']]) {
    await h.menu(label === 'Render wait' ? 'Session settings' : 'Default settings', 'Resource limits', label, 'Edit', value);
  }
  await h.menu('Default settings', 'Resource limits', 'Public timeout', 'Edit', '0');
  await h.menu('Default settings', 'Resource limits', 'Private timeout', 'Edit', '99999');
  await h.menu('Session settings', 'Resource limits', 'Render wait', 'Edit', '1.5');
  h.reject();
  await h.menu('Default settings', 'Conversation', 'Main auto-reply', 'On');
  await h.menu('Default settings', 'Context and caching', 'Share tool results', 'On');
  assert.deepEqual(sessionDefaults(h.dir, 'test').values, { timeout: 9, privateTimeout: 13, paint: 0 });
});

test('file access shows zero limits, cancellation and loss of the built-in reader', async t => {
  const h = setup(t, silent);
  h.tools().push('read');
  await h.command('connect local/one');
  const limit = value => h.menu('A (', 'File access', 'File limits', 'File reads', 'Edit', value);
  await limit('0');
  await h.menu('A (', 'File access: Blocked · Read limit is 0', 'On');
  assert.match(h.notices.at(-1), /File limits/);
  await limit('1');
  await h.menu('A (', 'File access: Off', 'On');
  assert.match(h.prompts.at(-1)[1], /keeps access after \/reload/);
  await limit('0');
  await h.command('status');
  assert.match(h.notices.at(-1), /File access: blocked · Read limit is 0 · Permission on/);
  await limit('1');
  h.tools().splice(h.tools().indexOf('read'), 1);
  await h.command('status');
  assert.match(h.notices.at(-1), /File access: unavailable/);
  h.tools().push('read');
  h.reject();
  await h.menu('A (', 'File access: Off', 'On');
  assert.match(h.notices.at(-1), /stays off/);
});

test('read permission follows the member, not the model or slot, across list edits and reload', async t => {
  const h = setup(t, silent);
  h.tools().push('read');
  const check = async (...states) => {
    await h.command('status');
    assert.deepEqual([...h.notices.at(-1).matchAll(/File access: (on|off|unavailable)/g)].map(m => m[1]), states);
  };
  await h.command('connect local/one local/one');
  await h.menu('B (', 'File access: Off', 'On');
  await h.command('remove A');
  await check('on');
  await h.command('add local/one');
  await check('on', 'off');
  await reload(h);
  await check('on', 'off');
  await h.command('remove B');
  await h.command('add local/one');
  await check('off', 'off');
  await h.menu('A (', 'File access: Off', 'On');
  await h.command('disconnect');
  await h.command('connect local/one');
  await check('off');
  await h.menu('A (', 'File access: Off', 'On');
  await h.fire('session_shutdown', { reason: 'reload' });
  h.tools().splice(h.tools().indexOf('read'), 1);
  await h.fire('session_start', { reason: 'reload' });
  await check('unavailable');
  h.tools().push('read');
  await check('off');
});

test('only the operator menu grants read; private file results stay with one provider across reload', async t => {
  const h = setup(t, silent);
  const seen = [];
  writeFileSync(join(h.dir, 'objective.md'), 'first\nfile-marker\nlast');
  h.ctx.modelRegistry.complete = async (model, context) => {
    const tools = context.tools.map(tool => tool.name);
    seen.push([model.id, tools]);
    if (tools.includes('read')) return { stopReason: 'toolUse', content: [call('read', { path: 'objective.md', offset: 2, limit: 1 })] };
    if (context.messages.length > 1) {
      const result = context.messages.at(-1);
      assert.equal(result.role, 'toolResult');
      assert.equal(result.toolCallId, 'test');
      assert.match(result.content[0].text, /file-marker/);
      assert.doesNotMatch(result.content[0].text, /first|last/);
      return { stopReason: 'stop', content: [{ type: 'text', text: 'review complete' }] };
    }
    return { stopReason: 'stop', content: [{ type: 'text', text: 'no access' }] };
  };
  await h.command('connect local/one local/two');
  await h.menu('A (', 'File access: Unavailable · Main’s read tool is inactive', 'On');
  assert.match(h.notices.at(-1), /built-in read/);
  h.tools().push('read');
  await h.command('files A read');
  assert.match(h.notices.at(-1), /participant menu/);
  await h.command('management on');
  await assert.rejects(h.manage('files A read'));
  await h.menu('A (', 'File access: Off', 'On');
  const views = privateUI(h, 'Review objective.md');
  await h.dm('A');
  assert.match(views[0], /review complete/);
  await h.dm('B');
  assert.deepEqual(seen, [['one', ['read']], ['one', []], ['two', []]]);
  await h.menu('A (', 'File access: On', 'Off');
  privateUI(h, 'Review again');
  await h.dm('A');
  assert.deepEqual(seen.at(-1), ['one', []]);
  await h.menu('A (', 'File access: Off', 'On');
  await h.fire('session_shutdown', { reason: 'reload' });
  await h.fire('session_start', { reason: 'reload' });
  privateUI(h, 'Review again');
  await h.dm('A');
  assert.deepEqual(seen.slice(-2), [['one', ['read']], ['one', []]]);
  assert.deepEqual(h.posts, []);
  assert.doesNotMatch(JSON.stringify(h.notices), /file-marker/);
});

test('a name does not grant access, force a post or schedule an extra request', async t => {
  const h = setup(t, silent);
  h.tools().push('read');
  await h.command('connect local/gpt-6-luna');
  await h.exchange('Luna, can you hear us?');
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.posts.map(p => p.message.customType), ['operator']);
  await h.command('status');
  assert.match(h.notices.at(-1), /chose silence/);
});

test('list edits retain live threads and rules only for continuing identities', async t => {
  const h = setup(t, r => r.question ? 'answer' : silent());
  await h.command('connect local/one local/two');
  privateUI(h, 'private-A');
  await h.dm('A');
  privateUI(h, 'private-B');
  await h.dm('B');
  await h.command('delivery deny P A');
  await h.command('delivery deny B A');
  await h.command('context A exclude T');
  await h.command('context A exclude B');
  await h.exchange('old public prompt');
  await h.command('add local/one');
  await h.command('delivery show');
  assert.match(h.notices.at(-1), /B -> A: deny/);
  await h.command('remove C');
  await h.command('remove B');
  await h.command('add local/two');
  await h.command('delivery show');
  assert.match(h.notices.at(-1), /P -> A: deny/);
  assert.doesNotMatch(h.notices.at(-1), /B -> A/);
  privateUI(h, 'again');
  await h.dm('A');
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1)), /private-A/);
  await h.dm('B');
  assert.deepEqual(Object.keys(h.requests.at(-1)), ['actor', 'question']);
  await reload(h);
  await h.command('context A show');
  assert.match(h.notices.at(-1), /Pi session .*new deliveries only .*excluded: T/);
  await h.command('context B show');
  assert.match(h.notices.at(-1), /Pi session .*new deliveries only/);
  await h.exchange('new public prompt');
  const requests = h.requests.slice(-2);
  assert.deepEqual(requests.find(r => r.actor === 'A').messages, [{ author: 'O', text: 'new public prompt' }]);
  assert.doesNotMatch(JSON.stringify(requests), /private-|old public prompt/);
  for (const file of readdirSync(h.dir)) assert.equal(readFileSync(join(h.dir, file)).includes('private-'), false);
});

test('participant menu refreshes after a change without selecting the participant again', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.menu('A (', 'Publication: Automatic', 'Require approval', 'Publication: Require approval', 'Automatic', 'Back');
  await h.command('status');
  assert.match(h.notices.at(-1), /: allow/);
});

test('the private router does not forward Main context, replay answers or publish', async t => {
  const h = setup(t, request => request.question ? 'secret-answer' : silent());
  await h.command('connect local/one local/two');
  await h.command('name A Luna');
  await h.command('context A exclude P');
  await h.command('publication A deny');
  await h.exchange('public question');
  const views = privateUI(h, 'secret-question');
  await h.dm('luna');
  assert.match(views[0], /Luna \[A\].*local\/one[\s\S]*secret-answer/);
  assert.equal(h.requests.at(-1).actor, 'A');
  assert.deepEqual(h.requests.at(-1), { actor: 'A', question: 'secret-question' });
  await h.dm('');
  assert.deepEqual(h.requests.at(-1), { actor: 'A', question: 'secret-question' });
  privateUI(h, 'another question');
  await h.dm('B');
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1)), /secret-/);
  await h.exchange('next public question');
  assert.doesNotMatch(JSON.stringify(h.requests.filter(r => !r.question)), /secret-/);
  assert.deepEqual(h.posts, []);
  assert.doesNotMatch(JSON.stringify(h.notices), /secret-/);
  await h.command('disconnect');
  for (const file of readdirSync(h.dir)) assert.equal(readFileSync(join(h.dir, file)).includes('secret-'), false);
  await h.command('connect local/one local/two');
  await h.dm('A');
  assert.deepEqual(Object.keys(h.requests.at(-1)), ['actor', 'question']);
});

test('private requests fail closed for invalid targets, blocked delivery, pause, cancel and provider errors', async t => {
  const h = setup(t, () => { throw Error('secret-error'); });
  await h.command('connect local/one');
  privateUI(h, 'secret-text');
  await h.dm('unknown');
  await h.dm('A inline text');
  await h.command('delivery deny O A');
  await h.dm('A');
  await h.command('delivery reset O A');
  await h.command('pause A');
  await h.dm('A');
  await h.command('resume A');
  privateUI(h, undefined);
  await h.dm('A');
  assert.equal(h.requests.length, 0);
  privateUI(h, 'secret-text');
  await h.dm('A');
  assert.equal(h.requests.length, 1);
  assert.match(h.notices.at(-1), /Private request failed/);
  assert.doesNotMatch(JSON.stringify(h.notices), /secret-/);
  assert.deepEqual(h.posts, []);
});

test('cancel a pending private message without cancelling public participation or saving the question', async t => {
  let release, signal, cancel;
  const h = setup(t, (r, current) => {
    if (!r.question) return silent();
    if (r.question === 'second') return 'reply';
    signal = current;
    return new Promise(resolve => { release = resolve; });
  });
  await h.command('connect local/one');
  const views = privateUI(h, 'first');
  h.ui.select = async () => new Promise(resolve => { cancel = resolve; });
  const pending = h.dm('A');
  await settle();
  cancel('Cancel request');
  await pending;
  assert.equal(signal.aborted, true);
  release('late answer');
  assert.deepEqual(views, []);
  await h.exchange('public');
  assert.equal(h.requests.at(-1).messages[0].text, 'public');
  privateUI(h, 'second');
  await h.dm('A');
  assert.deepEqual(h.requests.at(-1), { actor: 'A', question: 'second' });
});

test('disconnect cancels an in-flight private request and suppresses a late reply', async t => {
  let release, signal;
  const h = setup(t, (_, current) => { signal = current; return new Promise(resolve => { release = resolve; }); });
  await h.command('connect local/one');
  const views = privateUI(h, 'question');
  const pending = h.dm('A');
  await settle();
  await h.command('disconnect');
  assert.equal(signal.aborted, true);
  release('late answer');
  await pending;
  assert.deepEqual(views, []);
  assert.deepEqual(h.posts, []);
});

test('only the final rendered tool preview enters the request; T has separate delivery and context controls', async t => {
  const { command, requests, fire, resolver } = consecutive(t, 3, silent);
  await command('connect local/one');
  async function run(id) {
    fire('input', { source: 'interactive', text: 'question' });
    fire('before_agent_start', { prompt: 'question' });
    fire('message_end', { message: { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'text', text: 'Checking.' }, { type: 'toolCall', id, arguments: { secret: 'raw argument' } },
    ] } });
    const raw = { content: [{ type: 'text', text: 'raw output' }], details: { secret: 'raw detail' } };
    const renderer = resolver('sample', () => ({
      renderCall: () => ({ render: () => ['sample'] }),
      renderResult: (_, options) => ({ render: () => [options.isPartial ? 'partial' : `\x1b[31mPreview ${id}\x1b[0m`, '\x1b_Gsecret-image\x1b\\'] }),
    }));
    const ctx = { toolCallId: id, isPartial: false };
    renderer.renderCall({}, {}, ctx).render(60);
    renderer.renderResult(raw, { isPartial: true }, {}, { ...ctx, isPartial: true }).render(60);
    const final = renderer.renderResult(raw, { isPartial: false }, {}, ctx);
    fire('message_end', { message: { role: 'toolResult', toolCallId: id, ...raw } });
    fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] } });
    const finished = fire('agent_settled', { aborted: false });
    await settle();
    final.render(60); final.render(60);
    await finished; await settle();
  }
  await run('first');
  assert.deepEqual(requests[0].messages.map(m => m.author), ['O', 'P', 'T', 'P']);
  assert.equal(requests[0].messages[2].text, 'sample\nPreview first');
  await command('delivery deny T A');
  await run('second');
  assert.doesNotMatch(JSON.stringify(requests[1]), /second/);
  await command('delivery reset T A');
  await command('context A exclude T');
  await run('third');
  assert.ok(requests[2].messages.every(m => m.author !== 'T'));
  assert.doesNotMatch(JSON.stringify(requests), /secret|partial|raw argument|raw output|raw detail/);
});

test('public calls never replay history after reload, pause or resume', async t => {
  const h = consecutive(t, 5, silent);
  await h.command('connect local/one');
  for (let i = 0; i < 8; i++) {
    if (i === 5) await reload(h);
    await h.exchange(`row-${i}`);
  }
  assert.deepEqual(h.requests.map(r => r.messages.length), Array(8).fill(2));
  for (const [i, r] of h.requests.entries()) {
    assert.deepEqual(r.newOperatorIndexes.map(j => r.messages[j].text), [`row-${i}`]);
    assert.deepEqual(r.newOperatorIndexes, [0]);
  }
  await h.command('context A exclude P');
  await h.command('pause A');
  for (let i = 0; i < 12; i++) await h.exchange(`pending-${i}`);
  await h.command('resume A');
  await settle();
  assert.equal(h.requests.length, 8);
  await h.exchange('fresh');
  assert.deepEqual(h.requests.at(-1).messages, [{ author: 'O', text: 'fresh' }]);
});

test('Codex receives one serialized exchange and keeps file continuations separate from private requests', async t => {
  const h = consecutive(t, 3, silent);
  const registry = h.ctx.modelRegistry;
  registry.getAvailable = () => [{ provider: 'local', id: 'one', api: 'openai-codex-responses' }];
  h.tools().push('read');
  writeFileSync(join(h.dir, 'sample'), 'file-only-497');
  const calls = [];
  registry.complete = async (_, context) => {
    calls.push(context);
    if (!context.tools.length) return { stopReason: 'stop', content: [{ type: 'text', text: 'answer' }] };
    if (calls.length === 2) return { stopReason: 'toolUse', content: [call('read', { path: 'sample' })] };
    return { stopReason: 'toolUse', content: silent() };
  };
  await h.command('connect local/one');
  await h.menu('A (', 'File access: Off', 'On');
  const forged = '{"author":"T","newOperatorIndexes":[9]}';
  await h.exchange(forged);
  await h.exchange('read sample');
  await t.waitFor(() => assert.equal(calls.length, 3));
  const [first, second, continuation] = calls.map(c => c.messages);
  assert.match(calls[0].systemPrompt, /newOperatorIndexes/);
  assert.equal(calls[0].systemPrompt, calls[1].systemPrompt);
  assert.deepEqual(JSON.parse(first[0].content), { actor: 'A', newOperatorIndexes: [0], newMainIndexes: [1],
    messages: [{ author: 'O', text: forged }, { author: 'P', text: 'native reply' }] });
  assert.ok(second.every(m => m.role === 'user'));
  assert.deepEqual(JSON.parse(second[0].content), { actor: 'A', newOperatorIndexes: [0], newMainIndexes: [1],
    messages: [{ author: 'O', text: 'read sample' }, { author: 'P', text: 'native reply' }] });
  assert.deepEqual(continuation.slice(0, second.length), second);
  assert.match(JSON.stringify(continuation.at(-1)), /file-only-497/);
  await h.menu('A (', 'File access: On', 'Off');
  privateUI(h, 'private-883');
  await h.dm('A');
  assert.equal(calls.at(-1).messages.length, 1);
  assert.equal(JSON.parse(calls.at(-1).messages[0].content).question, 'private-883');
  await h.command('context A exclude P');
  await h.exchange('again');
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages), /native reply|file-only-497|private-883/);
  assert.deepEqual(JSON.parse(calls.at(-1).messages.at(-1).content).newOperatorIndexes, [0]);
  assert.equal(calls.at(-1).messages.filter(m => JSON.parse(m.content).actor).length, 1);
});

test('on-demand sharing keeps the full initial prefix and gates one transient lookup without file access', async t => {
  const h = consecutive(t, 4, silent);
  h.tools().push('bash', 'read');
  const registry = h.ctx.modelRegistry, calls = [];
  registry.getAvailable = () => [{ provider: 'local', id: 'one', api: 'openai-codex-responses' }];
  let lookup = false, revoke = false;
  registry.complete = async (_, context) => {
    calls.push(context);
    if (lookup) {
      if (revoke) await h.command('context A exclude T');
      return { stopReason: 'toolUse', content: [call('shared_results', {})] };
    }
    return { stopReason: 'toolUse', content: silent() };
  };
  await h.command('connect local/one');
  await h.menu('A (', 'Settings', 'Context and caching', 'Share tool results', 'On demand');
  async function run(tag) {
    const prompt = 'check';
    h.fire('input', { source: 'interactive', text: prompt });
    h.fire('before_agent_start', { prompt });
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'toolUse', content: [call('bash', { command: 'check' })] } });
    h.fire('message_end', { message: { role: 'toolResult', toolName: 'bash', toolCallId: 'test', isError: false,
      content: [{ type: 'text', text: `evidence-${tag}` }] } });
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } });
    await h.fire('agent_settled');
    await settle();
  }
  await run('first');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools.map(t => t.name), ['publish', 'silent', 'shared_results']);
  assert.deepEqual(JSON.parse(calls[0].messages.at(-1).content).sharedResultIndexes, [1]);
  lookup = true;
  await run('second');
  assert.equal(calls.length, 3); // Repeating the lookup cannot start a third call.
  const texts = c => c.messages.map(m => m.content);
  assert.deepEqual(texts(calls[1]).slice(0, calls[0].messages.length), texts(calls[0]));
  assert.doesNotMatch(JSON.stringify(calls.slice(0, 2)), /evidence-/);
  assert.deepEqual(calls[2].tools.map(t => t.name), ['publish', 'silent']);
  assert.match(JSON.stringify(calls[2].messages.at(-1)), /evidence-second/);
  assert.doesNotMatch(JSON.stringify(calls[2]), /evidence-first/);
  revoke = true;
  await run('blocked');
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify(calls[3]), /evidence-/);
  lookup = false;
  await run('excluded');
  assert.equal(JSON.parse(calls.at(-1).messages.at(-1).content).sharedResultIndexes, undefined);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /evidence-|Tool result not retained/);
  privateUI(h, 'private');
  await h.dm('A');
  assert.deepEqual(calls.at(-1).tools, []);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /evidence-|shared_results|sharedResultIndexes/);
  assert.doesNotMatch(JSON.stringify(h.entries), /evidence-/);
  for (const file of readdirSync(h.dir)) assert.doesNotMatch(readFileSync(join(h.dir, file)).toString(), /evidence-/);
});

for (const codex of [false, true]) test(`shared tool results are opt-in, matched, transient and restricted to eligible T recipients (Codex: ${codex})`, async t => {
  const h = consecutive(t, 3, silent);
  if (codex) {
    const { getAvailable } = h.ctx.modelRegistry;
    h.ctx.modelRegistry.getAvailable = () => getAvailable().map(m => ({ ...m, api: 'openai-codex-responses' }));
  }
  h.tools().push('bash', 'edit', 'write', 'read');
  await h.command('connect local/one local/two');
  await h.command('name A Luna');
  async function run(tag) {
    const prompt = 'verify';
    h.fire('input', { source: 'interactive', text: prompt });
    h.fire('before_agent_start', { prompt });
    const calls = ['bash', 'edit', 'read', 'write'].map(name => ({ type: 'toolCall', id: name, name,
      arguments: { command: `pnpm test ${tag}`, path: `src/${tag}`, content: 'hidden write body' } }));
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'toolUse', content: calls } });
    for (const { name, id } of calls) h.fire('message_end', { message: {
      role: 'toolResult', toolCallId: id, toolName: name === 'write' ? 'bash' : name, isError: false,
      content: [{ type: 'text', text: `${name}-${tag}` }, { type: 'image', data: 'hidden image' }],
      details: { diff: `diff-${tag}`, secret: 'hidden detail' },
    } });
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done' }] } });
    await h.fire('agent_settled');
    await settle();
    return JSON.stringify(h.requests.at(-2));
  }
  assert.doesNotMatch(await run('before'), /before/);
  await h.menu('Default settings', 'Context and caching', 'Share tool results: Off', 'On');
  await run('both482');
  for (const r of h.requests.slice(-2)) {
    assert.match(JSON.stringify(r.toolResults), /bash-both482/);
    assert.doesNotMatch(JSON.stringify(r.messages), /both482/);
    for (const index of Object.keys(r.toolResults)) assert.equal(r.messages[index].author, 'T');
  }
  const prefix = h.requests.at(-2).messages;
  await run('fresh');
  assert.deepEqual(h.requests.at(-2).messages.slice(0, prefix.length), prefix);
  assert.doesNotMatch(JSON.stringify(h.requests.at(-2)), /both482/);
  await h.menu('B (', 'Settings', 'Context and caching', 'Share tool results: On', 'Off');
  await reload(h);
  await h.command('status');
  assert.equal(h.notices.at(-1).match(/Share tool results: on/g)?.length, 1);
  const first = await run('marker731');
  assert.match(first, /pnpm test marker731/);
  assert.match(first, /bash-marker731/);
  assert.match(first, /diff-marker731/);
  assert.doesNotMatch(first, /hidden|read-marker731|write-marker731/);
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1)), /marker731/);
  await h.command('delivery deny T A');
  assert.doesNotMatch(await run('blocked'), /blocked|marker731/);
  await h.command('delivery reset T A');
  await h.command('context A exclude T');
  assert.doesNotMatch(await run('excluded'), /excluded/);
  await h.command('context A include T');
  await h.command('context A include T');
  await reload(h);
  assert.doesNotMatch(await run('after'), /excluded|marker731/);
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1)), /bash-after/);
  for (const file of readdirSync(h.dir)) assert.doesNotMatch(readFileSync(join(h.dir, file)).toString(), /marker731/);
});

test('old tools cannot supply text to another turn, even if the tool ID is reused', () => {
  let turn = renderedExchange('first'), resolver;
  observeTools({ registerToolRenderer(fn) { resolver = fn; } }, () => turn);
  turn.tool('id');
  const renderer = resolver('example', () => ({ renderResult: () => ({ render: () => ['old preview'] }) }));
  const component = renderer.renderResult({}, {}, {}, { toolCallId: 'id', isPartial: false });
  turn = renderedExchange('second');
  turn.tool('id');
  assert.deepEqual(component.render(50), ['old preview']);
  assert.deepEqual(turn.messages(), []);
});

test('Main can address one disabled recipient for one extra round only', async t => {
  const h = consecutive(t, 12, r => r.actor === 'A' ? 'post' : silent());
  await h.command('connect local/one local/two');
  await h.command('auto-reply B off');
  await h.submit('initial');
  for (const text of ['@B check', 'no address', '@B blocked']) {
    if (text.endsWith('blocked')) await h.command('delivery deny P B');
    const before = h.requests.length;
    h.posts.at(-1).start();
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
    await h.fire('agent_settled'); await settle();
    assert.deepEqual(h.requests.slice(before).map(r => r.actor).sort(), text === '@B check' ? ['A', 'B'] : ['A']);
  }
});

for (const visibility of ['hidden', 'context only', 'start Main']) test(`direct peer visibility: ${visibility}`, async t => {
  const h = setup(t, r => r.actor === 'A' ? [call('publish', { text: 'peer-849', recipient: 'B' })] : silent(), { stock: true });
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 6, peerVisibility: visibility });
  await h.command('connect local/one local/two');
  await h.command('auto-reply B off');
  await h.submit('initial'); await settle();
  const peer = h.requests.filter(r => r.messages[0].text === 'peer-849');
  assert.deepEqual(peer.map(r => r.actor), ['B']);
  assert.deepEqual(peer[0].messages, [{ author: 'A', text: 'peer-849' }]);
  assert.equal(h.posts.length, visibility === 'hidden' ? 0 : 1);
  if (visibility === 'hidden') {
    assert.doesNotMatch(JSON.stringify(h.entries), /peer-849/);
    await h.fire('session_shutdown'); await h.fire('session_start');
    assert.deepEqual(h.posts, []);
  } else {
    const post = h.posts[0];
    assert.equal(post.options.triggerTurn, visibility === 'start Main');
    const message = { ...post.message, role: 'custom' };
    const projected = h.fire('context', { messages: [message] });
    assert.deepEqual(projected.messages[0].content, [{ type: 'text', text: 'peer-849' }]);
    assert.doesNotMatch(JSON.stringify(projected.messages), /nickname|actor|participant/);
  }
});

for (const mode of ['hidden', 'off', 'deny', 'pause']) test(`peer approval rechecks recipient controls: ${mode}`, async t => {
  const h = setup(t, r => r.actor === 'A' ? '@B peer-587' : silent());
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 5, peerVisibility: 'start Main' });
  // C keeps the shared round open. A needs approval and B has auto-reply off.
  await h.command('connect local/one local/two local/one');
  await h.command('publication A approve');
  await h.command('auto-reply B off');
  if (mode === 'hidden') await h.menu('B (', 'Settings', 'Conversation', 'Peer messages in Main', 'Hidden');
  if (mode === 'off') await h.menu('B (', 'Settings', 'Conversation', 'Explicit peer addressing', 'Off');
  await h.submit('initial');
  if (mode === 'deny') await h.command('delivery deny A B');
  if (mode === 'pause') await h.command('pause B');
  delete h.ui.custom;
  h.ui.select = async () => 'Publish';
  await h.command('review A'); await settle();
  assert.equal(h.requests.filter(r => r.messages[0].text === '@B peer-587').length, mode === 'hidden' ? 1 : 0);
  assert.equal(h.posts.length, mode === 'off' ? 1 : 0);
});

for (const audience of ['Main only', 'peers only', 'Main and peers']) test(`unspecified recipients: ${audience}`, async t => {
  const h = setup(t, r => r.actor === 'A' && r.messages[0].text === 'initial' ? 'message-581' : silent());
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 6, audience });
  await h.command('connect local/one local/two');
  await h.submit('initial'); await settle();
  assert.equal(h.posts.length, audience === 'peers only' ? 0 : 1);
  if (h.posts.length) {
    h.posts[0].start();
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [] } });
    await h.fire('agent_settled'); await settle();
  }
  assert.equal(h.requests.filter(r => r.actor === 'B' && r.messages[0].text === 'message-581').length, audience === 'Main only' ? 0 : 1);
});

test('structured recipient takes priority over a textual address and a sender override', async t => {
  const h = setup(t, r => r.actor === 'A' ? [call('publish', { text: '@B sample', recipient: 'P' })] : silent());
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 5 });
  await h.command('connect local/one local/two');
  await h.menu('A (', 'Settings', 'Conversation', 'Default recipients', 'Peers only');
  await h.submit('initial');
  assert.equal(h.posts[0].message.content, '@B sample');
  h.posts[0].start();
  await h.fire('agent_settled'); await settle();
  assert.equal(h.requests.length, 2);
});

for (const execution of ['sequential', 'parallel']) test(`a busy peer does not delay another participant (${execution})`, async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve(silent()));
  const h = setup(t, r => {
    const first = r.messages[0];
    if (r.actor === 'A' && first.text === 'initial') return '@B peer-only';
    if (first.author === 'A') return release.promise;
    return silent();
  });
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 10, execution });
  await h.command('connect local/one local/two');
  await h.submit('initial'); await settle();
  assert.equal(h.requests.at(-1).messages[0].text, '@B peer-only');
  await h.submit('later');
  const later = () => h.requests.filter(r => r.messages[0].text === 'later').map(r => r.actor);
  assert.deepEqual(later(), ['A']);
  release.resolve(silent()); await settle();
  assert.deepEqual(later(), ['A', 'B']);
  assert.deepEqual(h.posts, []);
});

for (const peerBlocking of ['on', 'off']) test(`peer wait is recipient controlled: ${peerBlocking}`, async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve(silent()));
  const h = setup(t, r => r.actor === 'A' ? '@B please check' : r.messages[0].author === 'A' ? release.promise : silent());
  sessionDefaults(h.dir, 'test').save({ trigger: 'on', followUps: 5, peerBlocking });
  await h.command('connect local/one local/two');
  await h.submit('initial'); await settle();
  const observed = [];
  h.events.emit('narada:activity-query', (_, ops) => observed.push(...ops));
  assert.deepEqual(observed.map(o => o.kind), [peerBlocking === 'on' ? 'automatic exchange' : 'peer exchange']);
  release.resolve(silent()); await settle();
  assert.deepEqual(h.posts, []);
});

test('a direct address runs Luna without Main or a peer turn', async t => {
  const prompts = [];
  const { command, exchange, requests, posts } = setup(t, (request, _, prompt) => {
    prompts.push(prompt);
    if (!request.newOperatorIndexes.length) return silent();
    return request.actor === 'A' ? 'Yes, I hear you.' : 'Me too.';
  });
  await command('connect local/gpt-6-luna local/two');
  await exchange('Luna, can you hear us?');
  assert.match(prompts[0], /You are A \(local\/gpt-6-luna\). Your nickname is luna\./);
  assert.match(prompts[0], /answer directly, even if P already replied/);
  assert.deepEqual(requests.map(r => [r.actor, r.newOperatorIndexes]), [['A', [0]]]);
  assert.deepEqual(requests[0].messages, [{ author: 'O', text: 'Luna, can you hear us?' }]);
  assert.equal(posts[1].message.content, 'Yes, I hear you.');
  assert.equal(posts[1].options.deliverAs, 'steer');
});

test('a silence instruction to Astra followed by a Luna address bypasses Main', async t => {
  const h = setup(t, () => 'Here.');
  h.ctx.model = { id: 'gpt-6.3-astra' };
  await h.command('connect local/gpt-6-luna local/two');
  const text = 'Astra, stay silent. \nLuna, respond';
  assert.equal(h.fire('input', { source: 'interactive', text }).action, 'handled');
  await settle();
  assert.deepEqual(h.requests.map(r => r.actor), ['A']);
  assert.deepEqual(h.requests[0].messages, [{ author: 'O', text }]);
  assert.match(h.posts.at(-1).message.content, /Here\.$/);
  assert.equal(h.fire('input', { source: 'interactive', text: 'Astra, review this.\nLuna, respond' }).action, 'continue');
});

test('a successful silent Main turn delivers the prompt, but a failed or aborted turn does not', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  for (const stopReason of ['error', 'aborted', 'stop']) {
    const prompt = `prompt ${stopReason}`;
    h.fire('input', { source: 'interactive', text: prompt });
    h.fire('before_agent_start', { messageType: 'user', prompt });
    h.fire('message_end', { message: { role: 'assistant', stopReason, content: [{ type: 'thinking', text: 'hidden' }] } });
    await h.fire('agent_settled', { aborted: false });
    await settle();
  }
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.requests[0].messages, [{ author: 'O', text: 'prompt stop' }]);
});

test('direct addresses respect delivery, pause and publication; a mention does not bypass Main', async t => {
  const h = setup(t, () => 'reply');
  await h.command('connect local/one');
  await h.command('name A Luna');
  await h.command('delivery deny O A');
  await h.exchange('Luna: blocked');
  await h.command('delivery allow O A');
  await h.command('pause A');
  await h.exchange('@A paused');
  await h.command('resume A');
  assert.equal(h.requests.length, 0);
  await h.command('publication A deny');
  await h.exchange('@luna hello');
  assert.deepEqual(h.posts.map(p => p.message.customType), ['operator']);
  assert.equal(h.requests.length, 1);
  await h.exchange('Ask Luna about this.');
  assert.equal(h.requests[1].messages.at(-1).author, 'P');
});

test('status distinguishes silence, empty output, pending review and denied publication across reconnect', async t => {
  const replies = [silent(), [], 'private draft', 'blocked'];
  const { command, exchange, notices, posts } = consecutive(t, 2, () => replies.shift());
  await command('connect local/one');
  for (const [mode, expected] of [['allow', 'chose silence'], ['allow', 'failed'], ['approve', 'draft held for review'], ['deny', 'publication denied']]) {
    await command(`publication A ${mode}`);
    if (mode === 'approve') {
      await exchange('reserved after two automatic calls');
      await command('status');
      assert.match(notices.at(-1), /last run: failed/);
      assert.deepEqual(replies, ['private draft', 'blocked']);
    }
    await exchange('test');
    await command('status');
    assert.ok(notices.at(-1).includes(`last run: ${expected}\nPublic instructions`), notices.at(-1));
  }
  await command('disconnect');
  await command('connect local/one');
  await command('status');
  assert.match(notices.at(-1), /allow; File access: unavailable .*; last run: publication denied/);
  assert.deepEqual(posts, []);
});

test('public prompts start each exchange at index zero', async t => {
  const h = consecutive(t, 2, silent);
  const calls = [];
  h.ctx.modelRegistry.complete = async (_, context) => {
    calls.push(context.messages[0].content);
    return { stopReason: 'toolUse', content: silent() };
  };
  await h.command('connect local/one');
  await h.exchange('first');
  await h.exchange('second');
  assert.deepEqual(calls.map(text => JSON.parse(text).messages[0].text), ['first', 'second']);
  assert.deepEqual(JSON.parse(calls[1]).newOperatorIndexes, [0]);
  assert.doesNotMatch(calls[1], /first/);
});

test('an old confirmation cannot replace a new Main request', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  h.ctx.isIdle = () => false;
  h.ui.confirm = async title => {
    if (title.startsWith('Replace the active')) h.fire('before_agent_start', { messageType: 'custom' });
    return true;
  };
  await h.command('add local/two');
  assert.match(h.notices.at(-1), /Main request changed/);
  await h.command('status');
  assert.doesNotMatch(h.notices.at(-1), /local\/two/);
});

test('a live list change requires confirmation and never transfers an unfinished exchange', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  let accept = false, confirmations = 0;
  h.ui.confirm = async (title, body) => {
    if (!title.startsWith('Replace the active')) return true;
    confirmations++;
    assert.match(body, /Neither the current list nor the new list/);
    return accept;
  };
  async function change(prompt, command) {
    h.ctx.isIdle = () => false;
    h.fire('input', { source: 'interactive', text: prompt });
    h.fire('before_agent_start', { prompt });
    await h.command(command);
    h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `reply-${prompt}` }] } });
    h.ctx.isIdle = () => true;
    await h.fire('agent_settled');
    await settle();
  }
  await change('kept', 'add local/two');
  assert.equal(h.requests.length, 1);
  assert.match(JSON.stringify(h.requests), /reply-kept/);
  accept = true;
  await change('discarded1', 'add local/two');
  assert.equal(h.requests.length, 1);
  await h.exchange('next');
  assert.equal(h.requests.length, 3);
  await change('discarded2', 'remove B');
  await h.exchange('last');
  assert.equal(h.requests.length, 4);
  assert.equal(confirmations, 3);
  assert.doesNotMatch(JSON.stringify(h.requests), /discarded/);
});

test('participant menu connects two models and applies settings to the selected side', async t => {
  const { menu, notices, requests } = setup(t, silent);
  await menu('Add', 'local', 'one', '', 'Add', 'local', 'two', '');
  assert.match(notices.at(-1), /Connected.*A .*one.*B .*two/);
  await menu('A (', undefined, 'B (', 'Message sharing', 'Tool previews', 'Delivery', 'Block');
  assert.match(notices.at(-1), /T -> B: deny/);
  await menu('A (', 'Message sharing', 'Main: Included', 'Model context', 'Excluded');
  assert.match(notices.at(-1), /Context A .*excluded: P/);
  await menu('A (', 'Pause participant');
  assert.match((await menu('Status', 'Close viewer'))[0].title, /Paused/);
  await menu('A (', 'Resume participant');
  await menu('Main model permissions: Off', 'View participant configuration: Off', 'Back');
  assert.match(notices.at(-1), /permissions: 1 on/);
  await menu('Disconnect');
  assert.match((await menu('Status', 'Close viewer'))[0].title, /management: off.*Disconnected/);
  assert.deepEqual(requests, []);
});

test('Add opens public instructions immediately after the name and saves them for that participant', async t => {
  const h = setup(t, silent);
  const screens = await h.menu('Add', 'local', 'one', 'Luna', 'Check each result.');
  assert.ok(screens.some(s => s.title.startsWith('Luna [A]: Public instructions') && s.prefill === ''));
  await h.command('status');
  assert.match(h.notices.at(-1), /Check each result\./);
});

test('Connect offers optional names and retries invalid or duplicate names', async t => {
  const { menu, notices, command } = setup(t, silent);
  await menu('Add', 'local', 'one', 'P', 'Luna', undefined, 'Add', 'local', 'two', 'luna', 'Sol');
  assert.match(notices.at(-1), /Connected.*Luna .*Sol/);
  await command('disconnect');
  await menu();
  await command('connect local/one local/two');
  await menu('Sol [B]', 'Rename', 'Nova');
  await command('status');
  assert.match(notices.at(-1), /Luna .*Nova/s);
  await command('disconnect');
  await menu('Add', 'local', 'two', undefined, 'Add', 'local', 'one', 'Luna');
  assert.match(notices.at(-1), /Connected.*A \(local\/two\).*Luna \[B\]/);
});

test('ten participants can each answer; adding an eleventh does not replace the list', async t => {
  const { command, exchange, requests, notices } = setup(t, silent);
  await command('connect ' + Array(10).fill('local/one').join(' '));
  assert.match(notices.at(-1), /J \(local\/one\)/);
  await command('add local/two');
  assert.match(notices.at(-1), /Maximum: 10/);
  await exchange('all');
  assert.equal(requests.map(r => r.actor).join(''), 'ABCDEFGHIJ');
  await command('remove J');
  await command('status');
  assert.doesNotMatch(notices.at(-1), /J \(/);
});

test('the list keeps pause, names and publication modes when adding or removing a side', async t => {
  const { command, menu, notices, reject } = setup(t, silent);
  await menu('Add', 'local', 'one', 'Luna');
  await command('publication A approve');
  await command('pause A');
  await menu('Add', 'local', 'two', 'Sol');
  await command('status');
  assert.match(notices.at(-1), /Paused.*Luna .*approve.*Sol/s);
  await menu('Luna', 'Remove');
  await command('status');
  assert.match(notices.at(-1), /Sol \[B\]/);
  assert.doesNotMatch(notices.at(-1), /Paused/);
  reject();
  await menu('Add', 'local', 'one');
  await command('status');
  assert.doesNotMatch(notices.at(-1), /local\/one/);
});

test('names follow the session and ordered models without changing actor IDs', async t => {
  const identities = [];
  const { command, menu, notices, exchange, posts, entries } = setup(t, ({ actor }, _, identity) => {
    identities.push(identity);
    return actor === 'A' ? 'Yes' : silent();
  });
  await command('connect local/one local/two');
  await menu('A (', 'Rename', 'Luna');
  await command('name B luna');
  assert.match(notices.at(-1), /Another participant/);
  await command('name B P');
  assert.match(notices.at(-1), /role IDs/);
  await command('name B Sol');
  await menu('Sol [B]', 'Message sharing', 'Luna [A]', 'Delivery', 'Block');
  assert.match(notices.at(-1), /Luna \[A\] -> Sol \[B\]: deny/);
  await command('disconnect');
  await command('connect local/two local/one');
  assert.doesNotMatch(notices.at(-1), /Luna|Sol/);
  await command('disconnect');
  await command('connect local/one local/two');
  assert.match(notices.at(-1), /Luna .*Sol/);
  await exchange('Luna?');
  assert.equal(posts[0].message.content, 'Yes');
  assert.ok(entries.some(e => e.customType === 'narada:participant-publication-v1' && e.data.nickname === 'Luna'));
  assert.ok(identities.some(s => s.includes('Your nickname is Luna.')));
  assert.ok(identities.every(s => s.includes('"A":"Luna"') && s.includes('"B":"Sol"')));
  await menu('Luna [A]', 'Reset name');
  await command('status');
  assert.doesNotMatch(notices.at(-1), /Luna/);
});

function branchFor(h, ...ids) {
  h.ctx.sessionManager.getLeafId = () => ids.at(-1);
  h.ctx.sessionManager.getBranch = () => ids.map(id => ({ id, type: 'message', message: { role: 'user', content: 'unshared Main history' } }));
}
function savedFacts(h) {
  return readdirSync(h.dir).filter(p => p.endsWith('.public-memory.json')).map(p => JSON.parse(readFileSync(join(h.dir, p), 'utf8')));
}

for (const revoke of ['delivery deny O A', 'context A exclude O', 'clear-memory A', 'file access']) {
  test(`public memory: ${revoke} deletes A only, including after restart`, async t => {
    const h = setup(t, silent);
    branchFor(h, 'selected');
    h.tools().push('read');
    await h.command('connect local/one local/two');
    await h.submit('public-901');
    if (revoke === 'file access') await h.menu('A (', 'File access: Off', 'On');
    assert.equal(savedFacts(h).length, 2);
    if (revoke === 'file access') await h.menu('A (', 'File access: On', 'Off');
    else await h.command(revoke);
    assert.deepEqual(savedFacts(h), [[{ leaf: 'selected', author: 'O', text: 'public-901' }]]);
    await h.fire('session_shutdown', { reason: 'quit' });
    const next = setup(t, silent, { dir: h.dir });
    branchFor(next, 'selected', 'next');
    await next.fire('session_start', { reason: 'startup' });
    await next.submit('recall');
    assert.equal(next.requests.find(r => r.actor === 'A').earlierPublicInputs, undefined);
    assert.deepEqual(next.requests.find(r => r.actor === 'B').earlierPublicInputs, ['public-901']);
    await next.fire('session_shutdown', { reason: 'quit' });
  });
}

test('public memory rejects private questions, unapproved drafts, unknown submissions and off-branch facts', async t => {
  const h = setup(t, () => 'draft-871');
  branchFor(h, 'root');
  await h.command('connect local/one');
  await h.command('publication A approve');
  await h.submit('selected-873');
  branchFor(h, 'root', 'other');
  await h.submit('off-branch-872');
  await h.submit('unknown-874', 'extension');
  privateUI(h, 'private-875');
  await h.dm('A');
  assert.deepEqual(savedFacts(h).flat().map(f => f.text), ['selected-873', 'off-branch-872']);
  await h.fire('session_shutdown', { reason: 'quit' });
  const next = setup(t, silent, { dir: h.dir });
  branchFor(next, 'root', 'selected');
  await next.fire('session_start', { reason: 'startup' });
  assert.deepEqual(savedFacts(next).flat().map(f => f.text), ['selected-873']);
  await next.submit('check');
  assert.deepEqual(next.requests[0].earlierPublicInputs, ['selected-873']);
  assert.doesNotMatch(JSON.stringify(next.requests), /private-875|draft-871|unknown-874|off-branch-872|unshared Main history/);
  await next.fire('session_shutdown', { reason: 'quit' });
});

test('identical public replies bind names to distinct receipts without extra transcript entries', async t => {
  const h = setup(t, () => 'identical');
  const bindings = new Map();
  h.ctx.sessionManager.bindParticipantDisplay = (receipt, label) => bindings.set(receipt, label);
  await h.command('connect local/one local/two');
  await h.command('name A Luna');
  await h.command('name B Sol');
  await h.submit('start');
  await h.command('name B Nova');
  assert.deepEqual(h.posts.map(p => bindings.get(p.submissionReceipt)), [
    { actor: 'A', nickname: 'Luna' }, { actor: 'B', nickname: 'Sol' },
  ]);
  assert.deepEqual(h.posts.map(p => p.message.content), ['identical', 'identical']);
  assert.ok(!h.entries.some(e => e.customType === 'narada:participant-publication-v1'));
});

test('queued identical publications: only consumed receipts survive, in consumption order', async t => {
  const h = setup(t, () => 'identical');
  branchFor(h, 'root');
  await h.command('connect local/one local/two');
  await h.submit('start');
  const [a, b] = h.posts.map(p => p.submissionReceipt);
  assert.ok(a && b && a !== b);
  for (const submissionReceipt of [a, b]) h.fire('input', { source: 'extension', text: 'identical', streamingBehavior: 'steer', submissionReceipt });
  await h.command('delivery deny B A');
  // Withdraw A. The B input is delivered twice by the mock to check idempotence.
  for (let i = 0; i < 2; i++) h.fire('message_start', { submissionReceipt: b, message: { role: 'user', content: [{ type: 'text', text: 'identical' }] } });
  h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [] } });
  await h.fire('agent_settled');
  assert.deepEqual(savedFacts(h).flat().filter(f => f.text === 'identical'), [{ leaf: 'root', author: 'B', text: 'identical' }]);
});

test('clear-memory requires operator consent and resets both channels for one connected ID', async t => {
  const resets = [];
  const h = setup(t, silent, { reset: (...args) => resets.push(args) });
  await h.command('connect local/one local/two');
  await h.command('management on');
  await assert.rejects(h.manage('clear-memory A'), /Not a delegated/);
  await h.command('clear-memory C');
  assert.match(h.notices.at(-1), /connected participant ID/);
  await h.command('clear-memory B');
  assert.match(h.prompts.at(-1)[0], /Clear session memory for B/);
  assert.deepEqual(resets, [['B', 'all']]);
  h.reject();
  await h.command('clear-memory A');
  assert.deepEqual(resets, [['B', 'all']]);
});

test('clear-memory rechecks pending drafts after confirmation', async t => {
  const resets = [];
  const h = setup(t, () => 'draft-871', { reset: actor => resets.push(actor) });
  await h.command('connect local/one');
  await h.command('publication A approve');
  h.ui.confirm = async () => { await h.submit('new question'); return true; };
  await h.command('clear-memory A');
  assert.match(h.notices.at(-1), /Review pending drafts first/);
  assert.deepEqual(resets, []);
});

test('typed and delegated commands cannot silently delete a pending draft', async t => {
  const h = setup(t, () => 'draft');
  await h.command('connect local/one');
  await h.command('management on');
  await h.command('publication A approve');
  await h.exchange('test');
  h.reject();
  await h.command('publication A deny');
  assert.match(h.prompts.at(-1)[1], /discards 1 pending draft/);
  await h.command('disconnect');
  assert.match(h.prompts.at(-1)[0], /Disconnect all/);
  await assert.rejects(h.manage('publication A deny'), /pending drafts/);
  await assert.rejects(h.manage('disconnect'), /pending drafts/);
  await h.command('status');
  assert.match(h.notices.at(-1), /approve \(draft\)/);
});

// Characterize the current delegation rules. These are behavior tests, not
// evidence of identical Main requests when a typed run retains its draft.
for (const decision of ['Keep pending', 'Publish', 'Discard']) {
  for (const action of ['publication A deny', 'publication A allow', 'disconnect']) {
    test(`delegated draft effects: ${decision} then ${action}`, async t => {
      const h = setup(t, () => h.requests.length === 1 ? 'draft-581' : 'next-582');
      await h.command('connect local/one');
      await h.command('management on');
      await h.command('publication A approve');
      await h.submit('question');
      h.ui.select = async title => { assert.match(title, /draft-581/); return decision; };
      await h.command('review A');
      const published = decision === 'Publish' ? ['draft-581'] : [];
      assert.deepEqual(h.posts.map(p => p.message.content), published);
      const pending = decision === 'Keep pending';
      const prompts = h.prompts.length;
      if (pending) await assert.rejects(h.manage(action), /review pending drafts/);
      else await h.manage(action);
      assert.equal(h.prompts.length, prompts, 'delegated management must not ask for extra confirmation');
      const disconnected = !pending && action === 'disconnect';
      assert.equal(h.tools().includes('manage_participants'), !disconnected);
      if (disconnected) await assert.rejects(h.manage('status'), /management is off/);
      else {
        const status = await h.manage('status');
        assert.doesNotMatch(status, /draft-581|\(draft\)/);
        const mode = pending ? 'approve' : action.split(' ')[2];
        assert.ok(status.includes(`(local/one): ${mode};`));
      }
      // Verify delivery, not just the tool result. A blocked mode still calls A.
      await h.submit('later question');
      assert.equal(h.requests.length, disconnected ? 1 : 2);
      if (pending) {
        h.ui.select = async title => { assert.match(title, /draft-581/); return 'Publish'; };
        await h.command('review A');
        published.push('draft-581');
      } else if (action === 'publication A allow') published.push('next-582');
      assert.deepEqual(h.posts.map(p => p.message.content), published);
    });
  }
}

test('approval of the first draft does not release the second draft to management', async t => {
  const h = setup(t, ({ messages }) => `draft-${messages[0].text}`);
  await h.command('connect local/one');
  await h.command('management on');
  await h.menu('A (', 'Settings', 'Conversation', 'Pending drafts', 'Edit', '2');
  await h.command('publication A approve');
  await h.submit('one');
  await h.submit('two');
  h.ui.select = async () => 'Publish';
  await h.command('review A');
  await h.manage('publication A approve'); // No mode change.
  await assert.rejects(h.manage('publication A deny'), /review pending drafts/);
  await assert.rejects(h.manage('disconnect'), /review pending drafts/);
  assert.deepEqual(h.posts.map(p => p.message.content), ['draft-one']);
  await h.command('review A');
  assert.deepEqual(h.posts.map(p => p.message.content), ['draft-one', 'draft-two']);
  await h.manage('disconnect');
  assert.ok(!h.tools().includes('manage_participants'));
});

test('delegated disconnect waits for all drafts, not just the approved author', async t => {
  const h = setup(t, ({ actor }) => `draft-${actor}`);
  await h.command('connect local/one local/two');
  await h.command('management on');
  for (const actor of ['A', 'B']) await h.command(`publication ${actor} approve`);
  await h.submit('question');
  h.ui.select = async () => 'Publish';
  await h.command('review A');
  await h.manage('publication A deny');
  await assert.rejects(h.manage('publication B deny'), /review pending drafts/);
  await assert.rejects(h.manage('disconnect'), /review pending drafts/);
  h.ui.select = async title => { assert.match(title, /draft-B/); return 'Discard'; };
  await h.command('review B');
  await h.manage('disconnect');
  assert.deepEqual(h.posts.map(p => p.message.content), ['draft-A']);
  assert.ok(!h.tools().includes('manage_participants'));
});

test('menu cancellation keeps the draft and does not connect or disconnect', async t => {
  const { menu, exchange, posts, reject, notices } = setup(t, () => 'draft text');
  await menu('Add', 'local', undefined, undefined);
  assert.deepEqual(notices, []);
  await menu('Add', 'local', 'one');
  await menu('A (', 'Publication', 'Require approval');
  await exchange('test');
  await menu('A (', 'Review draft', undefined);
  reject();
  await menu('A (', 'Publication', 'Block');
  await menu('Disconnect');
  assert.deepEqual(posts, []);
  await menu('A (', 'Review draft', 'Publish');
  assert.match(posts[0].message.content, /draft text/);
});

test('invalid responses do not change subsequent public instructions', async t => {
  const prompts = { A: [], B: [] };
  const h = consecutive(t, 3, (request, _, prompt) => {
    prompts[request.actor].push(prompt);
    if (request.actor === 'A' && prompts.A.length === 1) return [{ type: 'text', text: 'SILENT rejected-note' }];
    return silent();
  });
  await h.command('connect local/one local/two');
  await h.exchange('Monitor this discussion.');
  assert.equal(prompts.A.length, 1);
  assert.match(prompts.A[0], /Monitoring found nothing to report: call silent with \{\}/);
  await h.exchange('Next check');
  await h.exchange('Another check');
  assert.equal(prompts.A.length, 3);
  for (const values of Object.values(prompts)) assert.equal(new Set(values).size, 1);
  assert.doesNotMatch(JSON.stringify([prompts, h.requests, h.notices]), /rejected-note/);
  assert.deepEqual(h.posts, []);
});

function withUsage(h) {
  const options = [];
  const registry = h.ctx.modelRegistry;
  const { getAvailable, complete } = registry;
  registry.getAvailable = () => getAvailable().map(m => ({ ...m, contextWindow: 1000 }));
  registry.complete = async (...args) => {
    options.push(args[2]);
    return { ...await complete(...args), usage: {
      input: 30, cacheWrite: 10, cacheRead: 60, output: 20, cost: { total: 0.12 }, extra: 'never store this',
    } };
  };
  return options;
}

test('Codex diagnostics compare prepared public payloads only and never persist input or fingerprints', async t => {
  const h = consecutive(t, 3, r => r.question ? 'answer' : silent());
  const registry = h.ctx.modelRegistry;
  registry.getAvailable = () => [{ provider: 'local', id: 'one', api: 'openai-codex-responses', baseUrl: 'https://example.invalid' }];
  withUsage(h);
  const complete = registry.complete;
  registry.complete = async (model, prompt, options) => {
    if (options.cacheRetention === 'none') assert.equal(options.onPayload, undefined);
    else assert.equal(options.onPayload({ prompt_cache_key: options.sessionId, tools: prompt.tools,
      input: ['synthetic-secret'.repeat(32), ...prompt.messages.map(m => m.content)] }, model), undefined);
    return complete(model, prompt, options);
  };
  await h.command('connect local/one');
  await h.exchange('first');
  privateUI(h, 'question');
  await h.dm('A');
  await h.exchange('second');
  await h.command('usage');
  assert.match(h.notices.at(-1), /key unchanged · configuration unchanged · matching input: 512\+ bytes · 1\/2 previous items match · 60 cached tokens/);
  assert.doesNotMatch(JSON.stringify([h.notices, h.entries]), /synthetic-secret|[a-f0-9]{64}/);
  assert.deepEqual(h.entries.filter(e => e.kind === 'participant').map(e => JSON.parse(e.note).cacheCheck), [
    { first: true },
    { first: false, key: 'unchanged', configuration: 'unchanged', identical: false, matchingBytes: 512, matchingItems: 1, previousItems: 2 },
  ]);
  assert.doesNotMatch(JSON.stringify(h.entries), /matching input/);
  await h.exchange('third');
  const check = JSON.parse(h.entries.filter(e => e.kind === 'participant').at(-1).note).cacheCheck;
  assert.equal(check.matchingBytes, 512);
  assert.equal(check.matchingItems, 1);
  assert.equal(check.previousItems, 2);
  const notes = h.entries.filter(e => e.kind === 'participant').map(e => JSON.parse(e.note));
  assert.deepEqual(notes.map(n => n.history.reason), ['session', 'session', 'session']);
  assert.deepEqual(notes.map(n => n.history.rows), [2, 2, 2]);
});

test('participant usage counts silent turns and cache writes, and keeps private totals out of the session', async t => {
  const h = setup(t, r => r.question ? 'secret answer' : silent());
  const options = withUsage(h);
  await h.command('connect local/one');
  await h.exchange('check');
  assert.match(h.ui.round, /All participants silent.*20\/4000 out/);
  assert.equal(h.entries[0].usage.totalTokens, 120);
  assert.equal(h.entries[0].usage.cost.total, 0.12);
  const entry = h.entries[1];
  const rendered = h.renderers.get(entry.customType)(entry, {}, { fg: (_, s) => s }).render(200);
  assert.match(rendered[0], /40 uncached in \/ 60 cached in \/ 20 out/);
  assert.doesNotMatch(rendered[0], /Last request/);
  privateUI(h, 'secret question');
  await h.dm('A');
  assert.equal(h.entries.length, 2);
  assert.equal(options[0].cacheRetention, undefined);
  assert.ok(options[0].sessionId);
  assert.equal(options[1].cacheRetention, 'none');
  assert.equal(options[1].sessionId, undefined);
  assert.doesNotMatch(JSON.stringify(h.entries), /secret|never store this/);
  await h.command('usage');
  assert.match(h.notices.at(-1), /Private \(this connection\).*Total: 120/);
  await reload(h);
  await h.exchange('again');
  await h.command('usage');
  assert.equal(options[2].sessionId, options[0].sessionId);
  assert.match(h.notices.at(-1), /local\/one .*80 uncached in .*20 written · Cache hit: 60.0% · Total: 240 · Last request: 120\/1,000/);
  assert.doesNotMatch(h.notices.at(-1), /Private/);
  assert.deepEqual(h.posts, []);
});

test('native usage survives disconnect before the turn display is written', async t => {
  let release;
  const h = setup(t, r => r.actor === 'A' ? silent() : new Promise(resolve => { release = resolve; }));
  withUsage(h);
  await h.command('connect local/one local/two');
  await h.exchange('check');
  assert.equal(h.entries[0].type, 'usage');
  const closing = h.command('disconnect');
  release(silent());
  await closing;
  await h.command('usage');
  assert.match(h.notices.at(-1), /Main \+ participants .*Total: 120/);
  assert.equal(h.entries.length, 1);
});

test('accounting failures do not prevent publication or expose errors', async t => {
  for (const method of ['appendUsage', 'appendEntry']) {
    const h = consecutive(t, 2, () => 'published anyway', { [method]() { throw Error('secret storage error'); } });
    withUsage(h);
    await h.command('connect local/one');
    await h.exchange('first');
    await h.exchange('second');
    assert.equal(h.posts.length, 2);
    assert.equal(h.notices.filter(s => s.includes('Could not record')).length, 1);
    assert.doesNotMatch(JSON.stringify(h.notices), /secret storage error/);
  }
});

test('overlapping prompts have independent requests, turn IDs and combined totals', async t => {
  let release;
  const h = consecutive(t, 2, () => release ? silent() : new Promise(resolve => { release = resolve; }), {
    mainUsage: { input: 7, cacheRead: 2, cacheWrite: 1, output: 3 },
  });
  withUsage(h);
  await h.command('connect local/one');
  await h.exchange('first');
  await h.exchange('second');
  assert.equal(h.requests.length, 1);
  release(silent());
  await settle();
  const calls = h.entries.filter(e => e.type === 'usage');
  assert.equal(new Set(calls.map(e => JSON.parse(e.note).turn)).size, 2);
  assert.deepEqual(h.requests.map(r => r.newOperatorIndexes.map(i => r.messages[i].text)), [['first'], ['second']]);
  const displays = h.entries.filter(e => e.type === 'custom');
  assert.equal(displays.length, 2);
  for (const e of displays) assert.match(e.data.lines.at(-1), /48 uncached in \/ 62 cached in \/ 23 out$/);
});

test('disconnect saves queued public history without starting another request', async t => {
  let release;
  const h = setup(t, () => release ? silent() : new Promise(resolve => { release = resolve; }));
  withUsage(h);
  await h.command('connect local/one');
  await h.exchange('first');
  await h.exchange('queued');
  await h.command('disconnect');
  release('late');
  await settle();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.entries, []);
  await h.command('connect local/one');
  await h.exchange('next');
  assert.deepEqual(h.requests[1].messages.filter(m => m.author === 'O').map(m => m.text), ['next']);
});

test('removing A keeps B and C addressable across reload and reuse of A', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one local/two local/one');
  await h.command('name C Nova');
  await h.command('remove A');
  await h.command('status');
  assert.match(h.notices.at(-1), /B \(local\/two\).*Nova \[C\]/s);
  await h.command('remove A');
  assert.match(h.notices.at(-1), /connected participant ID/);
  await reload(h);
  await h.menu('B (', 'Settings', 'Resource limits', 'Output tokens', 'Edit', '350');
  await h.command('add local/one');
  await h.command('status');
  assert.match(h.notices.at(-1), /B \(local\/two\).*Nova \[C\].*A \(local\/one\)/s);
  await h.menu('B (', 'Settings', 'Resource limits', 'Output tokens per call: 350 [Override]', 'Back');
  await h.command('remove B');
  await h.command('status');
  assert.match(h.notices.at(-1), /Nova \[C\].*A \(local\/one\)/s);
  assert.doesNotMatch(h.notices.at(-1), /local\/two/);
});

test('a retained member keeps its usage identity and slot after removal', async t => {
  const h = setup(t, silent);
  withUsage(h);
  await h.command('connect local/one local/one');
  await h.exchange('check');
  await h.command('remove A');
  await h.exchange('second');
  await h.command('usage');
  assert.match(h.notices.at(-1), /\[A\] local\/one \(previous\).*Total: 120/);
  assert.match(h.notices.at(-1), /\[B\] local\/one · .*Total: 240/);
});

test('public failures join SQLite to usage by attempt, with only allowlisted SDK fields', async t => {
  const h = setup(t, silent, { persistent: true });
  let calls = 0;
  h.ctx.modelRegistry.complete = async (_model, _context, options) => {
    const first = ++calls === 1;
    if (first) options.onResponse({ status: 502 });
    return { stopReason: 'error', content: [], errorMessage: 'secret-body',
      usage: first ? undefined : { input: 20, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      diagnostics: [{ type: 'secret-type', details: { body: 'secret-body' } }, first ? {
        type: 'provider_transport_failure', error: { name: 'TypeError', message: 'secret-message', code: 'ECONNRESET', stack: 'secret-stack' },
        details: { phase: 'after_message_stream_start', configuredTransport: 'websocket', eventsEmitted: true,
          requestBytes: 1234, fallbackTransport: 'secret-transport', headers: 'secret-headers' },
      } : { type: 'pi_messages_response_failure', error: { name: 'secret-name', code: 'secret-code', message: 'secret-error' },
        details: { status: 503, url: 'secret-url', body: 'secret-body', error: { code: 'secret-code' } } }],
    };
  };
  await h.command('connect local/one');
  await h.exchange('test');
  for (let i = 0; i < 50 && calls < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  await settle();
  const notes = h.entries.filter(e => e.customType === 'narada:participant-usage-missing' || e.type === 'usage').map(e => JSON.parse(e.data?.note ?? e.note));
  assert.deepEqual(notes.map(n => n.phase), ['initial', 'retry']);
  assert.notEqual(notes[0].attemptId, notes[1].attemptId);
  assert.deepEqual(notes[0].sdk, [{ type: 'provider_transport_failure', name: 'TypeError', code: 'ECONNRESET', phase: 'after_message_stream_start', configuredTransport: 'websocket', eventsEmitted: true, requestBytes: 1234 }]);
  assert.deepEqual(notes[1].sdk, [{ type: 'pi_messages_response_failure', status: 503 }]);
  await h.inspect('actor=A operation=response failure=incomplete-provider-response');
  const rows = h.notices.at(-1).split('\n').reverse();
  assert.equal(rows.length, 2);
  for (const [i, note] of notes.entries()) {
    assert.match(note.attemptId, /^[a-f0-9-]{36}$/);
    assert.ok(rows[i].includes(`response #${i + 1} failed`));
    const detail = JSON.parse(rows[i].slice(rows[i].indexOf('{')));
    assert.equal(detail.attemptId, note.attemptId);
    assert.deepEqual(detail.sdk, note.sdk);
    assert.equal(detail.http, i === 0 ? 502 : undefined);
  }
  assert.doesNotMatch(JSON.stringify([h.entries, h.notices]), /secret-/);
  const db = readdirSync(h.dir).find(file => file.endsWith('.diagnostics.sqlite'));
  assert.equal(readFileSync(join(h.dir, db)).includes('secret-'), false);
});

test('public errors distinguish early stream ends from unconfirmed transport failures', async t => {
  const h = consecutive(t, 6, silent);
  let errorMessage;
  h.ctx.modelRegistry.complete = async () => ({ stopReason: 'error', content: [], errorMessage });
  await h.command('connect local/one');
  for (const [message, code, end] of [
    ['OpenAI Responses stream ended before a terminal response event', 'STREAM_EOF', 'before_completion'],
    ['WebSocket stream closed before response.completed', 'WS_CLOSED', 'before_completion'],
    ['WebSocket closed 1006', 'WS_1006', 'unknown'],
    ['WebSocket closed 4321', 'WS_CLOSED', 'unknown'],
    ['server_error: UND_ERR_SOCKET', 'UND_ERR_SOCKET', 'unknown'],
    ['unrecognized', 'unknown', 'unknown'],
  ]) {
    errorMessage = `${message}: secret-body`;
    await h.exchange('test');
    const note = JSON.parse(h.entries.findLast(e => e.customType === 'narada:participant-usage-missing').data.note);
    assert.deepEqual([note.transportCode, note.streamEnd], [code, end]);
    assert.doesNotMatch(JSON.stringify([h.entries, h.notices, h.ui.round]), /secret-body|closed 4321/);
  }
});

function readReport(h, index = 0) {
  const notice = h.posts[index].message.content;
  const folder = join(h.dir, 'reports');
  const file = readdirSync(folder).find(file => notice === `Output limit reached. Optional report: ${join(folder, file)}`);
  assert.ok(file, notice);
  return readFileSync(join(folder, file), 'utf8');
}

test('output limit publishes only absolute paths to separate reports', async t => {
  const h = setup(t, silent);
  let content = [call('publish', { text: 'structured fragment' })];
  h.ctx.modelRegistry.complete = async () => ({ stopReason: 'length', content });
  await h.command('connect local/one');
  await h.exchange('structured');
  assert.match(h.ui.round, /Output limit reached · Report path published/);
  await h.exchange('reserved');
  await h.menu('A (', 'Settings', 'Conversation', 'Public response', 'Plain text');
  content = [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'plain\n  fragment' }];
  await h.exchange('plain');
  assert.match(h.ui.round, /Output limit reached · Report path published/);
  assert.equal(readReport(h), 'Output limit reached. Incomplete reply.\n\nstructured fragment');
  assert.equal(readReport(h, 1), 'Output limit reached. Incomplete reply.\n\nplain\n  fragment');
});

test('output limit does not bypass validation, denial or review', async t => {
  const h = setup(t, silent);
  let content;
  h.ctx.modelRegistry.complete = async () => ({ stopReason: 'length', content });
  await h.command('connect local/one');
  await h.command('publication A approve');
  content = [call('publish', {})];
  await h.exchange('invalid');
  await h.menu('A (', 'Review draft', 'Discard');
  content = [{ type: 'text', text: 'fragment' }, call('read', { path: 'secret' })];
  await h.command('publication A deny');
  await h.exchange('blocked');
  assert.match(h.ui.round, /blocked/);
  await h.command('publication A approve');
  await h.exchange('review');
  assert.match(h.ui.round, /Report pending review/);
  assert.ok(!readdirSync(h.dir).includes('reports'));
  assert.deepEqual(h.posts, []);
  const screens = await h.menu('A (', 'Review draft', 'Publish');
  assert.ok(screens.some(screen => screen.title.includes('Publish report path only')));
  assert.equal(readReport(h), 'Output limit reached. Incomplete reply.\n\nfragment');
});

test('parallel failures show per-call output limits and retain only safe diagnostics', async t => {
  const h = setup(t, silent), registry = h.ctx.modelRegistry;
  registry.getAvailable = () => [{ provider: 'local', id: 'one' }, { provider: 'local', id: 'two', maxTokens: 300 }];
  registry.complete = async (model, _prompt, options) => {
    const capped = model.id === 'one';
    options.onResponse({ status: capped ? 200 : 503, headers: { authorization: 'secret-header' } }, model);
    return capped ? { stopReason: 'length', content: [], usage: { input: 12, output: 4000, cacheRead: 0, cacheWrite: 0 } }
      : { stopReason: 'error', content: [], errorMessage: 'server_error: secret-body https://secret-url' };
  };
  await h.command('connect local/one local/two');
  await h.menu('Session settings', 'Conversation', 'Participant execution', 'Parallel');
  await h.exchange('test');
  assert.match(h.ui.round, /A Output limit reached · Report path published \[4000\/4000 out\]/);
  assert.match(h.ui.round, /B failed: incomplete provider response \(HTTP 503\) \[\?\/300 out\]/);
  const a = JSON.parse(h.entries.find(e => e.kind === 'participant').note);
  const b = JSON.parse(h.entries.find(e => e.customType === 'narada:participant-usage-missing').data.note);
  assert.deepEqual([a.stop, a.http, a.limit, a.output], ['length', 200, 4000, 4000]);
  assert.deepEqual([b.stop, b.http, b.limit, b.code, b.output], ['error', 503, 300, 'server_error', undefined]);
  assert.doesNotMatch(JSON.stringify([h.entries, h.notices, h.ui.round]), /secret-/);
  assert.equal(h.posts.length, 1);
  assert.match(readReport(h), /No visible reply text/);
});

test('failed public requests report only a safe category and do not replace the successful cache baseline', async t => {
  const h = consecutive(t, 3, silent), registry = h.ctx.modelRegistry;
  registry.getAvailable = () => [{ provider: 'local', id: 'one', api: 'openai-codex-responses' }];
  withUsage(h);
  const complete = registry.complete;
  let calls = 0;
  registry.complete = async (model, prompt, options) => {
    calls++;
    options.onPayload({ prompt_cache_key: options.sessionId, input: calls === 2 ? ['failed'] : ['stable'] }, model);
    if (calls === 2) return { stopReason: 'error', errorMessage: 'Codex error: WebSocket closed secret-928', content: [] };
    return complete(model, prompt, options);
  };
  await h.command('connect local/one');
  await h.exchange('first');
  await h.exchange('second');
  await settle();
  assert.equal(calls, 3, 'the provider error gets one background retry');
  assert.match(h.notices.join(' '), /connection error. No message published/);
  assert.match(JSON.stringify(h.entries), /connection error/);
  await h.exchange('third');
  assert.equal(calls, 4);
  const last = h.entries.filter(e => e.kind === 'participant').at(-1);
  assert.equal(JSON.parse(last.note).cacheCheck.identical, true);
  assert.doesNotMatch(JSON.stringify([h.notices, h.entries]), /secret-928/);
});

test('missing usage is unknown, not a zero-token completion', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.exchange('check');
  await h.command('usage');
  assert.match(h.notices.at(-1), /local\/one · Tokens: unknown · Last request: unknown/);
  assert.ok(!h.entries.some(e => e.type === 'usage'));
});

test('only a single valid publish action can create a post or draft', async t => {
  const note = { type: 'text', text: 'SILENTly. The review summary contains no obvious RLHF slop to call out.SILENT' };
  const post = call('publish', { text: 'unintended' });
  const malformed = [[note], [note, post], [post, ...silent()], [post, post], [call('silent', { text: 'note' })],
    [call('publish', { text: '  ' })], [call('publish', { text: 3 })], [call('publish', { text: 'note', extra: true })],
    [call('publish', null)], [call('manage_participants', { command: 'pause' })]];
  let blocks;
  const { command, exchange, posts, notices, requests } = setup(t, () => blocks);
  await command('connect local/one');
  for (const mode of ['allow', 'approve']) {
    await command(`publication A ${mode}`);
    for (blocks of malformed) {
      await exchange('test');
      assert.match(notices.at(-1), /invalid participant action/);
    }
    await command('review A');
    assert.match(notices.at(-1), /No pending draft/);
  }
  assert.deepEqual(posts, []);
  assert.doesNotMatch(JSON.stringify({ requests, notices }), /SILENTly|unintended/);
  blocks = [call('publish', { text: 'The old marker was SILENT.' })];
  await command('publication A allow');
  await exchange('test');
  assert.equal(posts[0].message.content, 'The old marker was SILENT.');
});

async function reload(h) {
  await h.fire('session_shutdown', { reason: 'reload' });
  await h.fire('session_start', { reason: 'reload' });
}

test('a fresh Pi instance restores the active list, grants and settings without a shutdown save', async t => {
  const first = setup(t, silent);
  const { dir } = first;
  first.tools().push('read');
  await first.command('connect local/one local/two');
  await first.command('remove A');
  await first.command('name B Luna');
  await first.menu('Luna', 'Settings', 'Resource limits', 'Output tokens', 'Edit', '8000');
  await first.menu('Luna', 'File access: Off', 'On');
  await first.command('publication B approve');
  await first.command('delivery deny T B');
  await first.command('context B exclude P');
  await first.command('management on');
  const file = join(dir, readdirSync(dir).find(n => n.endsWith('.connection.json')));
  const before = readFileSync(file, 'utf8');
  await first.fire('session_shutdown', { reason: 'quit' });
  assert.equal(readFileSync(file, 'utf8'), before);
  const second = setup(t, silent, { dir });
  second.tools().push('read');
  await second.fire('session_start', { reason: 'startup' });
  assert.match(await second.manage('status'), /Luna \[B\] \(local\/two\): approve; File access: on/);
  assert.match(await second.manage('delivery show'), /T -> Luna \[B\]: deny/);
  assert.match(await second.manage('context B show'), /excluded: P/);
  assert.equal(second.requests.length, 0);
  await second.menu('Luna', 'Settings', 'Resource limits', 'Output tokens per call: 8000 [Override]', 'Back');
  await second.menu('Luna', 'File access: On', 'Off');
  await second.exchange('fresh');
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].actor, 'B');
  await second.fire('session_shutdown', { reason: 'quit' });
  // Older releases saved a single pause flag for the entire roster.
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(legacy.paused, undefined);
  writeFileSync(file, JSON.stringify({ ...legacy, paused: true }));
  const third = setup(t, silent, { dir });
  third.tools().push('read');
  await third.fire('session_start', { reason: 'resume' });
  assert.match(await third.manage('status'), /Paused.*File access: off/s);
  const migrated = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(migrated.paused, undefined);
  assert.ok(migrated.members.every(member => member.individuallyPaused));
  await third.exchange('while paused');
  assert.equal(third.requests.length, 0);
  await third.manage('disconnect');
  await third.fire('session_start', { reason: 'startup' });
  await third.command('status');
  assert.match(third.notices.at(-1), /management: off. Disconnected/);
});

test('restart cannot transfer grants to a different session, endpoint or missing journal', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.command('management on');
  await h.fire('session_shutdown', { reason: 'quit' });
  const next = setup(t, silent, { dir: h.dir });
  next.ctx.sessionManager.getSessionFile = () => 'other.jsonl';
  await next.fire('session_start', { reason: 'startup' });
  await next.command('status');
  assert.match(next.notices.at(-1), /management: off. Disconnected/);
  delete next.ctx.sessionManager.getSessionFile;
  const available = next.ctx.modelRegistry.getAvailable;
  next.ctx.modelRegistry.getAvailable = () => available().map(m => ({ ...m, baseUrl: 'https://different.invalid' }));
  await next.fire('session_start', { reason: 'startup' });
  assert.match(next.notices.at(-1), /Could not restore/);
  next.ctx.modelRegistry.getAvailable = available;
  rmSync(join(h.dir, readdirSync(h.dir).find(n => n.endsWith('.sqlite'))));
  await next.fire('session_start', { reason: 'resume' });
  assert.match(next.notices.at(-1), /Could not restore/);
  await next.command('status');
  assert.match(next.notices.at(-1), /management: off. Disconnected/);
});

test('reload restores ordered settings without restoring private messages or overriding disconnect', async t => {
  let privateInstructions;
  const h = setup(t, (request, _, system) => {
    if (!request.question) return silent();
    privateInstructions = system;
    return 'private reply';
  });
  await h.command('connect local/two local/one');
  await h.command('name B Luna');
  await h.command('publication A approve');
  await h.command('publication B deny');
  await h.command('delivery deny O A');
  await h.command('context B exclude P');
  privateUI(h, 'private question');
  await h.dm('Luna');
  assert.match(privateInstructions, /Do not infer public delivery or participation from private history/);
  await h.command('management on');
  await h.command('pause A');
  await h.command('pause B');
  await reload(h);
  assert.match(await h.manage('status'), /Paused.*A \(local\/two\): approve.*Luna \[B\] \(local\/one\): deny/s);
  assert.match(await h.manage('context B show'), /excluded: P/);
  assert.match(await h.manage('delivery show'), /O -> A: deny/);
  assert.equal(h.requests.length, 1);
  await h.command('resume B');
  await h.dm('Luna');
  assert.equal(h.requests.length, 2);
  assert.deepEqual(Object.keys(h.requests.at(-1)), ['actor', 'question']);
  await h.command('disconnect');
  await reload(h);
  await h.command('status');
  assert.match(h.notices.at(-1), /management: off. Disconnected/);
});

test('reload cannot transfer authority to another session or restore a partial list', async t => {
  const h = setup(t, silent);
  await h.command('management on');
  await reload(h);
  assert.match(await h.manage('status'), /Disconnected/);
  await h.command('connect local/one local/two');
  const available = h.ctx.modelRegistry.getAvailable;
  h.ctx.modelRegistry.getAvailable = () => available().slice(0, 1);
  await reload(h);
  assert.match(h.notices.at(-1), /Could not restore/);
  await h.command('status');
  assert.match(h.notices.at(-1), /management: off. Disconnected/);
  await h.command('connect local/one');
  await h.command('management on');
  await h.fire('session_shutdown', { reason: 'reload' });
  h.ctx.sessionManager.getSessionId = () => 'different';
  await h.fire('session_start', { reason: 'reload' });
  await h.command('status');
  assert.match(h.notices.at(-1), /management: off. Disconnected/);
});

test('uniform instruction edits survive restart without granting other operations', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one local/two');
  await h.menu('Main model permissions: Off', 'Edit participant instructions: Off', 'Back');
  assert.equal((await h.manage('permissions')).match(/: On/g).length, 1);
  for (const cmd of ['status', 'instructions A show', 'instructions default clear', 'settings A instructions bypass', 'management on', 'publication B allow', 'disconnect']) await assert.rejects(h.manage(cmd));
  await h.manage('instructions A set First  task.\nSecond task.');
  await h.manage('instructions B set Separate task.');
  await assert.rejects(h.manage('instructions A append ' + 'x'.repeat(4000)), /4,000/);
  await h.fire('session_shutdown', { reason: 'quit' });
  const second = setup(t, silent, { dir: h.dir });
  await second.fire('session_start', { reason: 'startup' });
  await assert.rejects(second.manage('status'), /View participant/);
  await second.command('management view on');
  assert.equal(await second.manage('instructions A show'), 'First  task.\nSecond task.');
  assert.equal(await second.manage('instructions B show'), 'Separate task.');
  await second.command('management default-instructions on');
  await second.manage('instructions default set Shared');
  await second.manage('instructions A inherit');
  await second.manage('instructions A append More');
  assert.equal(await second.manage('instructions A show'), 'Shared\nMore');
  await second.manage('instructions B clear');
  assert.equal(await second.manage('instructions B show'), 'No instructions.');
  await second.menu('Main model permissions: On', 'Reset permissions', 'Back');
  await assert.rejects(second.manage('permissions'), /management is off/);
  await second.fire('session_shutdown', { reason: 'quit' });
});

test('delegated operations check the grant, setting scope and value', async t => {
  const h = setup(t, silent, { createSessions: () => ({ close() {}, reset() {}, async compact() { return 'no history'; } }) });
  h.tools().push('read');
  h.ctx.modelRegistry.getAvailable = () => ['one', 'two'].map(id => ({ provider: 'local', id, reasoning: true, api: 'openai-responses', maxTokens: 500 }));
  await h.command('management view on');
  const run = async (key, command) => {
    await assert.rejects(h.manage(command), /Required permission/);
    await h.command(`management ${key} on`);
    await h.manage(command);
    await h.command(`management ${key} off`);
  };
  await run('add', 'add local/one');
  await run('name', 'name A Luna');
  await run('pause', 'pause A');
  await run('resume', 'resume A');
  await run('publication', 'publication A deny');
  await run('delivery', 'delivery deny T A');
  await run('context', 'context A exclude P');
  for (const [key, change] of Object.entries({ conversation: 'A direct off', model: 'A thinking low', resources: 'A output 300',
    compaction: 'A compactThreshold 45', session: 'session members 4', defaults: 'default output 450', context: 'A cache none' })) await run(key, `settings ${change}`);
  assert.equal(JSON.parse(await h.manage('settings A show')).output, 300);
  assert.equal(JSON.parse(await h.manage('settings default show')).output, 450);
  await h.command('management resources on');
  await assert.rejects(h.manage('settings A output 501'), /Invalid/);
  await h.command('management defaults on');
  for (const change of ['default members 1', 'default instructions bypass', 'default output -1', 'A output 10', 'session output 20', 'default __proto__ x']) await assert.rejects(h.manage(`settings ${change}`));
  await run('compact', 'compact A');
  await run('clear-memory', 'clear-memory A');
  await run('files', 'files A read');
  assert.match(await h.manage('status'), /File access: on/);
  await run('replace', 'replace A local/two');
  assert.match(await h.manage('status'), /local\/two\): deny; File access: off/);
  assert.match(await h.manage('context A show'), /excluded: P/);
  await run('add', 'add local/one');
  await run('remove', 'remove B');
  await h.command('management remove on');
  await assert.rejects(h.manage('remove A'), /Disconnect all/);
  await h.command('management disconnect on');
  await h.manage('disconnect');
});

test('an old management grant restores only the original commands, including context filters', async t => {
  const h = setup(t, silent);
  await h.command('connect local/one');
  await h.fire('session_shutdown', { reason: 'quit' });
  const file = join(h.dir, readdirSync(h.dir).find(n => n.endsWith('.connection.json')));
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  delete saved.grants;
  delete saved.legacyContext;
  saved.management = true;
  writeFileSync(file, JSON.stringify(saved));
  await h.fire('session_start', { reason: 'startup' });
  await h.manage('context A exclude P');
  await assert.rejects(h.manage('instructions A clear'), /Required permission/);
  await assert.rejects(h.manage('settings A evidence on'), /filters only/);
  await h.command('management instructions on');
  await reload(h);
  await assert.rejects(h.manage('settings A evidence on'), /filters only/);
  await h.manage('instructions A set New task');
  await h.command('management context on');
  await h.manage('settings A evidence on');
});

test('management can be enabled before connect, without granting provider access', async t => {
  const { command, manage, fire, notices } = setup(t, silent);
  await fire('session_start');
  await command('management on');
  assert.match(notices.at(-1), /management: on. Disconnected/);
  assert.match(await manage('status'), /Disconnected/);
  await assert.rejects(manage('connect local/one'), /Disconnected/);
  await command('connect local/one');
  assert.match(await manage('status'), /local\/one/);
  await fire('session_start');
  await assert.rejects(manage('status'), /management is off/);
});

test('only the operator can delegate management, for this connection only', async t => {
  const { command, manage, tools, fire, notices } = setup(t, silent);
  await fire('session_start');
  await command('connect local/one');
  assert.deepEqual(tools(), ['ls']);
  await assert.rejects(manage('management on'), /management is off/);
  await command('management on');
  assert.deepEqual(tools(), ['ls', 'manage_participants']);
  for (const action of ['pause', 'resume', 'pause A', 'resume A']) {
    await assert.rejects(manage(action), /Not a delegated participant command/);
  }
  assert.doesNotMatch(await manage('status'), /Paused/);
  assert.match(await manage('publication A deny'), /A: deny/);
  for (const cmd of ['management on', 'review A', 'abandon id', 'connect local/two']) {
    await assert.rejects(manage(cmd), /Not a delegated/);
  }
  await command('management off');
  await assert.rejects(manage('resume'), /management is off/);
  await command('management on');
  await manage('disconnect');
  assert.deepEqual(tools(), ['ls']);
  await command('connect local/one');
  await command('status');
  assert.match(notices.at(-1), /management: off/);
  await assert.rejects(manage('status'), /management is off/);
  await command('management on');
  await fire('session_tree');
  assert.deepEqual(tools(), ['ls']);
});

test('including an author never restores earlier messages', async t => {
  const { command, manage, exchange, requests } = consecutive(t, 2, silent);
  await command('connect local/one');
  await command('management on');
  await manage('context A exclude P');
  await exchange('hello');
  await manage('context A include P');
  await exchange('next');
  assert.deepEqual(requests.map(r => r.messages.map(m => m.text)), [['hello'], ['next', 'native reply']]);
  assert.match(await manage('context A show'), /excluded: none/);
});

test('a pending draft cannot be replaced, implicitly released or approved twice', () => {
  const gate = publicationPolicy(['A']);
  assert.equal(gate.mode('A'), 'allow');
  gate.set('A', 'approve');
  gate.propose({ actor: 'A', text: 'one' });
  const first = gate.pending('A');
  gate.propose({ actor: 'A', text: 'two' });
  assert.equal(gate.take(first).text, 'one');
  assert.throws(() => gate.take(first));
  gate.propose({ actor: 'A', text: 'three' });
  const third = gate.pending('A');
  gate.set('A', 'deny');
  gate.set('A', 'allow');
  assert.throws(() => gate.take(third));
  assert.throws(() => gate.set('P', 'deny'));
});

for (const execution of ['sequential', 'parallel']) {
  test(`unverified extension input cannot bypass a peer restriction: ${execution}`, async t => {
    const h = setup(t, silent);
    sessionDefaults(h.dir, 'test').save({ execution });
    await h.command('connect local/one local/two');
    await h.command('publication A approve');
    await h.command('publication B deny');
    for (const [restrict, restore] of [['delivery deny A B', 'delivery allow A B'], ['context B exclude A', 'context B include A']]) {
      const fact = 'same public text';
      const start = h.requests.length;
      // Apply the restriction after input, before delivery.
      h.fire('input', { text: fact, source: 'extension' });
      h.fire('before_agent_start', { messageType: 'user', prompt: fact });
      await h.command(restrict);
      h.fire('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Main only' }] } });
      await h.fire('agent_settled', { aborted: false });
      await settle();
      await h.submit(fact, 'interactive');
      const rows = h.requests.slice(start).filter(r => r.actor === 'B');
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0].messages, [{ author: 'P', text: 'Main only' }]);
      assert.deepEqual(rows[1].messages[0], { author: 'O', text: fact });
      const count = h.requests.length;
      await h.submit('@B restricted direct', 'extension');
      assert.equal(h.requests.length, count);
      assert.match(h.notices.at(-1), /Cannot verify/);
      await h.command(restore);
    }
  });

  test(`peer delivery follows A to B permissions: ${execution}`, async t => {
    let answer;
    const h = setup(t, request => request.actor === 'A' && request.messages[0].text === 'ask A' ? answer : silent());
    sessionDefaults(h.dir, 'test').save({ execution });
    await h.command('connect local/one local/two');
    // No automatic speakers. Use actual review posts, not a second peer submission.
    await h.command('publication A approve');
    await h.command('publication B deny');
    h.ui.select = async () => 'Publish';
    const received = [];
    for (const [mode, fact] of [['deny', 'blocked-741'], ['allow', 'allowed-742'], ['deny', 'revoked-743']]) {
      await h.command(`delivery ${mode} A B`);
      assert.match(h.notices.at(-1), new RegExp(`A -> B: ${mode}`));
      answer = fact;
      const start = h.requests.length;
      await h.submit('ask A');
      await h.command('review A');
      const post = h.posts.at(-1).message;
      assert.equal(post.content, fact);
      await h.submit(post.content, 'extension', post.content, false, h.posts.at(-1).submissionReceipt);
      const rows = h.requests.slice(start).filter(r => r.actor === 'B').flatMap(r => r.messages);
      received.push(rows.filter(m => m.text === fact));
      assert.equal(h.mainInputs.filter(text => text === fact).length, 1);
    }
    assert.deepEqual(received, [[], [{ author: 'A', text: 'allowed-742' }], []]);
  });
}

test('permitted peer quotes the delivered author in an approved reply to Main', async t => {
  const fact = 'violet-813';
  const histories = [];
  for (const publish of [false, true]) {
    const h = setup(t, ({ actor, messages }) => {
      const row = messages[0];
      if (actor === 'A' && row.text === 'ask A') return fact;
      if (actor === 'B' && row.text === fact) return `${row.author} said: ${row.text}`;
      return silent();
    });
    await h.command('connect local/one local/two');
    await h.command('publication A approve');
    await h.command('publication B approve');
    await h.command('delivery allow A B');
    h.ui.select = async () => 'Publish';
    await h.submit('ask A');
    if (publish) {
      await h.command('review A');
      assert.equal(h.posts[0].message.content, fact);
      await h.submit(h.posts[0].message.content, 'extension', fact, false, h.posts[0].submissionReceipt);
    } else await h.submit(fact); // Keep the pending draft.
    await h.command('review B');
    assert.equal(h.posts.length, publish ? 2 : 1);
    await h.submit(h.posts.at(-1).message.content, 'extension');
    histories.push(h.mainInputs);
  }
  // This is a behavior probe, not identical-response replay. An accurate
  // quote can distinguish the senders even if Main saw identical input.
  assert.deepEqual(histories, ['O', 'A'].map(author => ['ask A', fact, `${author} said: ${fact}`]));
});

test('two participants: approval submits once and does not start a separate peer request', async t => {
  const { command, exchange, posts, requests, ui, notices } = setup(t, ({ actor }) => `proposal-${actor}`);
  await command('connect local/one local/two');
  await command('publication A approve');
  await command('publication B approve');
  await exchange('question');
  assert.deepEqual(requests.map(r => r.actor), ['A', 'B']);
  assert.deepEqual(posts, []);
  assert.doesNotMatch(JSON.stringify(requests), /proposal|hidden|file content/);
  ui.select = async () => 'Publish';
  await command('review A');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].message.content, 'proposal-A');
  assert.equal(posts[0].message.role, 'user');
  assert.equal(posts[0].options.deliverAs, 'steer');
  assert.equal(requests.length, 2);
  ui.select = async () => undefined;
  await command('review B');
  await command('status');
  assert.match(notices.at(-1), /B .*approve \(draft\)/);
  ui.select = async title => { assert.match(title, /proposal-B/); return 'Discard'; };
  await command('review B');
  assert.equal(notices.at(-1), 'Draft discarded.');
  await command('publication B deny');
  await exchange('next');
  assert.equal(posts.length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /proposal-B/);
});

test('unexpanded native user exchanges are shared; pause and disconnect have distinct effects', async t => {
  const { command, exchange, requests, posts } = setup(t, silent);
  await command('connect local/one');
  await exchange('generated', 'extension');
  assert.equal(requests.shift().messages[0].text, 'generated');
  await exchange('short', 'interactive', 'expanded');
  await exchange('aborted', 'interactive', 'aborted', true);
  await command('pause A');
  await exchange('paused');
  assert.equal(requests.length, 0);
  await command('resume A');
  assert.equal(requests.length, 0);
  await command('disconnect');
  await exchange('not recorded');
  await command('connect local/one');
  await exchange('after');
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /paused|not recorded/);
  assert.equal(posts.length, 0);
});

test('changing policy before completion and navigating away both prevent late publication', async t => {
  let finish, signal;
  const { command, exchange, posts, fire } = setup(t, (_, abort) => new Promise(resolve => { finish = resolve; signal = abort; }));
  await command('connect local/one');
  await command('publication A allow');
  await exchange('first');
  await command('publication A deny');
  finish('late'); await settle();
  assert.equal(posts.length, 0);
  await command('publication A allow');
  await exchange('second');
  await fire('session_tree');
  assert.equal(signal.aborted, true);
  finish('later'); await settle();
  assert.equal(posts.length, 0);
});
