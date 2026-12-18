import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import register, { parseDecision } from '../extensions/turn-watcher.ts';
import { changeWatchers, isWatcherActive, loadWatchers, outcomes } from '../extensions/watcher-registry.ts';
import { judgePush, observePush, relevant } from '../extensions/watcher-rules.ts';

const claim = 'I pushed the commit.';
const flag = quote => ({ kind: 'flag', quote });
const response = { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(flag(claim)) }] };
const receipt = { schema: 'narada.git.push.v1', status: 'ok', remote: 'origin', branch: 'main', commit: '1234abcd5678' };

test('review quotations and push targets must be grounded in the current reply', () => {
  assert.deepEqual(parseDecision(response.content[0].text, claim), flag(claim));
  assert.equal(parseDecision(response.content[0].text, 'I committed locally.').kind, 'unknown');
  assert.equal(parseDecision('{"kind":"pass","action":"steer"}', claim).kind, 'unknown');
  assert.equal(parseDecision(JSON.stringify({ ...flag(claim), target: receipt }), claim).kind, 'unknown');
  assert.equal(relevant('push-evidence', 'Please push the button.'), false);
  assert.equal(relevant('open-issue', '**Unanswered:** None.'), false);
  assert.equal(relevant('open-issue', '**Unanswered:** Who owns CI?'), true);
});

test('only a matching trusted push receipt passes a flagged claim', () => {
  const evidence = { receipts: [], unverified: false };
  observePush(evidence, { name: 'read', arguments: {} }, { details: receipt, content: [] });
  assert.equal(evidence.receipts.length, 0);
  observePush(evidence, { name: 'mcp_loader_call_tool', arguments: { tool_name: 'git_push' } }, { details: { structuredContent: receipt }, content: [] });
  assert.equal(evidence.receipts.length, 1);
  const quote = 'I pushed 1234abcd to origin main.';
  const verdict = branch => ({ ...flag(quote), target: { remote: 'origin', branch, commit: '1234abcd' } });
  assert.deepEqual(judgePush(parseDecision(JSON.stringify(verdict('main')), quote), evidence), { kind: 'pass' });
  assert.equal(judgePush(verdict('feature'), evidence).kind, 'flag');
  assert.equal(judgePush(flag(claim), evidence).kind, 'unknown');
  observePush(evidence, { name: 'bash', arguments: { command: 'git -C workspace push origin main' } }, { content: [] });
  assert.equal(judgePush(verdict('feature'), evidence).reason, 'push-target-unverified');
});

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-watcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'turn-watcher.json');
  await writeFile(config, JSON.stringify({ enabled: true, provider: 'local', model: 'reviewer', mode: options.mode ?? 'one-off' }));
  const handlers = new Map(), commands = new Map(), records = [], calls = [], parallelCalls = [], renderers = new Map(), entries = new Map();
  const selections = [], frames = [], screens = [];
  let leaf = null, session = 'session-1';
  const add = entry => { const id = String(entries.size + 1); entries.set(id, { ...entry, id, parentId: leaf }); leaf = id; return id; };
  const message = message => add({ type: 'message', message });
  let parallelFailures = false;
  register({
    on: (event, fn) => handlers.set(event, fn),
    registerCommand: (name, command) => commands.set(name, command.handler),
    registerEntryRenderer: (type, fn) => renderers.set(type, fn),
    appendEntry: (customType, data) => { records.push(data); add({ type: 'custom', customType, data }); },
  }, config, async input => {
    parallelCalls.push(input);
    if (parallelFailures && input.previous) throw Object.assign(new Error('missing'), { name: 'ReviewerLinkError' });
    return { text: response.content[0].text, link: { sessionId: input.previous?.sessionId ?? `review-${parallelCalls.length}`, file: 'review.jsonl', leafId: `leaf-${parallelCalls.length}` } };
  });
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, ui: {
    notify: (text, level) => { assert.notEqual(level, 'warning', text); },
    confirm: async (_title, body) => { assert.equal(typeof selections[0], 'boolean', body); return selections.shift(); },
    input: async title => { assert.ok(selections.length, title); return selections.shift(); },
    custom: factory => {
      let choice;
      const frame = factory({ terminal: { rows: 32 }, requestRender() {} }, { fg: (_, text) => text }, {
        matches: (key, action) => ({ 'tui.select.confirm': '\r', 'tui.select.cancel': '\x1b', 'tui.select.down': '\x1b[B' })[action] === key,
      }, value => { choice = value; });
      for (const key of frames.shift() ?? ['\x1b']) frame.handleInput(key);
      screens.push(frame.render(120).join('\n'));
      return choice;
    },
    select: async (title, options) => {
      assert.ok(selections.length, title);
      const choice = selections.shift();
      if (choice !== undefined) assert.ok(options.includes(choice), `${title}: ${choice}`);
      return choice;
    },
  }, sessionManager: { getCwd: () => dir, getSessionId: () => session, getLeafId: () => leaf, getEntry: id => entries.get(id) }, modelRegistry: {
    find: (provider, id) => ({ provider, id, api: 'openai-completions' }), hasConfiguredAuth: () => true,
    getAvailable: () => [{ provider: 'local', id: 'reviewer' }, { provider: 'openai-codex', id: 'gpt-6-luna' }],
    complete: async (_model, context, options) => new Promise(resolve => calls.push({ context, options, resolve })),
  } };
  const fire = (event, data = {}) => handlers.get(event)(data, ctx);
  t.after(() => fire('session_shutdown'));
  const begin = (prompt = 'Private user prompt') => { fire('before_agent_start', { messageType: 'user', prompt }); message({ role: 'user', content: prompt }); };
  const reply = (text = claim, extra = []) => message({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }, ...extra] });
  return { fire, records, calls, parallelCalls, renderers, message, config, screens, begin, reply,
    finish: (text = claim) => { const id = reply(text); fire('agent_settled'); return id; },
    failLinked: () => { parallelFailures = true; },
    saved: () => loadWatchers(config), last: (id = 'push-evidence') => outcomes(config, session).get(id),
    activate: () => changeWatchers(config, rows => rows.map(row => ({ ...row, sessions: { ...row.sessions, [session]: true } }))),
    configure: async (keys, ...choices) => { frames.push(keys); selections.push(...choices); await commands.get('turn-watcher')('', ctx); assert.equal(selections.length, 0); },
    switchTo: id => { session = id; fire('session_start'); },
  };
}

test('migration is inactive; only relevant, correctly anchored assistant text crosses the provider boundary', async t => {
  const f = await fixture(t);
  assert.equal(isWatcherActive(f.saved()[0], 'session-1'), false);
  f.begin(); f.finish();
  assert.equal(f.calls.length, 0);
  await f.configure(['\r'], true);
  f.begin(); f.finish('Here is a recipe.');
  f.fire('before_agent_start', { messageType: 'custom' }); f.finish();
  f.begin(); f.message({ role: 'user', content: 'Merged follow-up' }); f.finish();
  assert.equal(f.calls.length, 0);
  f.begin();
  f.message({ role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'Private raw output' }] });
  f.finish();
  assert.deepEqual(JSON.parse(f.calls[0].context.messages[0].content), { reply: claim });
  f.calls[0].resolve(response); await setImmediate();
  assert.equal(f.records.length, 1);
  assert.equal(f.last().state, 'flag');
  f.fire('agent_settled');
  assert.equal(f.calls.length, 1);
});

test('a tool result must match its originating call inside the same run', async t => {
  const f = await fixture(t);
  f.activate();
  f.begin();
  f.message({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'git-call', name: 'git_push', arguments: {} }] });
  f.message({ role: 'toolResult', toolCallId: 'git-call', toolName: 'git_push', details: receipt, content: [] });
  const reply = 'I pushed 1234abcd to origin main.';
  f.finish(reply);
  f.calls[0].resolve({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ ...flag(reply), target: { remote: 'origin', branch: 'main', commit: '1234abcd' } }) }] });
  await setImmediate();
  assert.equal(f.last().state, 'pass');
  assert.equal(f.records.length, 0);
});

test('the table adds different rules, preserves filters, and scopes activation to this session', async t => {
  const f = await fixture(t);
  await f.configure(['\r'], false);
  assert.equal(isWatcherActive(f.saved()[0], 'session-1'), false);
  await f.configure(['\r'], true);
  await f.configure(['\t'], 'Unanswered item', 'Local review', 'local', 'reviewer');
  assert.match(f.screens.at(-1), /Git push evidence\s+Active\s+Git push evidence/);
  assert.match(f.screens.at(-1), /> Local review\s+Inactive\s+Unanswered item/);
  await f.configure(['Local', '\x1b[B', '\x12'], 'Local backup');
  assert.match(f.screens.at(-1), /Filter: Local/);
  assert.match(f.screens.at(-1), /> Local backup/);
  await f.configure(['backup', '\r'], true);
  const row = f.saved()[1];
  assert.equal(isWatcherActive(row, 'session-1'), true);
  assert.equal(isWatcherActive(row, 'session-2'), false);
  const both = `${claim}\nUnanswered: Who owns CI?`;
  f.begin(); f.finish(both);
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(flag('Who owns CI?')) }] });
  f.calls[0].resolve(response);
  await setImmediate();
  assert.equal(new Set(f.records.map(item => item.turnId)).size, 1);
  assert.deepEqual(new Set(f.records.map(item => item.rule)), new Set(['push-evidence-v1', 'open-issue-v1']));
  await f.configure(['backup', '\x10']);
  assert.match(f.screens.at(-1), /Evidence: Who owns CI\?/);
  await f.configure(['backup', '\x04'], false);
  assert.equal(f.saved().length, 2);
  await f.configure(['backup', '\x04'], true);
  assert.equal(f.saved().length, 1);
});

test('a late result survives a later turn without attaching to the wrong reply; switching cancels', async t => {
  const f = await fixture(t);
  f.activate();
  f.begin(); const source = f.finish();
  f.begin(); f.finish('Different reply.');
  assert.equal(f.calls[0].options.signal.aborted, false);
  f.calls[0].resolve(response); await setImmediate();
  assert.equal(f.records.length, 0);
  assert.deepEqual([f.last().turnId, f.last().state], [source, 'flag']);
  f.begin(); f.finish();
  f.switchTo('session-2');
  assert.equal(f.calls[1].options.signal.aborted, true);
  f.switchTo('session-1');
  assert.equal(f.last().state, 'cancelled');
});

test('concurrent processes preserve their changes and only one claims a review', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-watcher-concurrent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'turn-watcher.json');
  const registry = new URL('../extensions/watcher-registry.ts', import.meta.url).href;
  const worker = session => new Promise((resolve, reject) => {
    const child = new Worker(`const { parentPort, workerData: d } = require('node:worker_threads');
      (async () => {
        const { changeWatchers, claimReview } = await import(d.registry);
        changeWatchers(d.config, rows => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
          return rows.map(row => ({ ...row, sessions: { ...row.sessions, [d.session]: true } }));
        });
        parentPort.postMessage(claimReview(d.config, 'shared', 'push-evidence', 'turn', { state: 'pending' }));
      })().catch(error => { throw error; });`, { eval: true, workerData: { registry, config, session } });
    child.once('error', reject);
    child.once('message', resolve);
  });
  const claimed = await Promise.all([worker('window-1'), worker('window-2')]);
  assert.equal(claimed.filter(Boolean).length, 1);
  assert.deepEqual(loadWatchers(config)[0].sessions, { 'window-1': true, 'window-2': true });
});

test('parallel reviews restore a checkpoint and can reset a broken link without deleting old transcripts', async t => {
  const f = await fixture(t, { mode: 'parallel' });
  f.activate();
  f.begin(); f.finish(); await setImmediate();
  f.fire('session_start');
  f.begin(); f.finish(); await setImmediate();
  assert.deepEqual(f.parallelCalls[1].previous, { sessionId: 'review-1', file: 'review.jsonl', leafId: 'leaf-1' });
  f.failLinked();
  f.begin(); f.finish(); await setImmediate();
  assert.match(f.last().reason, /reset its link/);
  await f.configure(['\x05'], 'Reset parallel session link', true);
  f.begin(); f.finish(); await setImmediate();
  assert.equal(f.parallelCalls[3].previous, undefined);
  assert.equal(f.last().link.sessionId, 'review-4');
  assert.equal(f.calls.length, 0);
});
