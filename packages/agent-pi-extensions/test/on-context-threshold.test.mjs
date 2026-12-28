import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extension from '../extensions/on-context-threshold.ts';
import { registerSnippets } from '../extensions/snippet.ts';

test('recurring thresholds coalesce skipped milestones and reset after compaction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-threshold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Map();
  const sent = [];
  let command;
  extension({ on: (name, handler) => handlers.set(name, handler), registerCommand: (_, options) => { command = options.handler; }, sendMessage: message => { sent.push(message.content); handlers.get('agent_end')({ messages: [{ ...message, role: 'custom' }, { role: 'assistant', stopReason: 'stop' }] }, ctx); } }, join(dir, 'settings.json'));
  let percent;
  const ctx = { ui: { notify() {} }, getContextUsage: () => ({ percent }) };
  const settle = value => { percent = value; handlers.get('agent_settled')({}, ctx); };
  await command('every 20 report', ctx);
  settle(19);
  settle(65);
  settle(65);
  assert.deepEqual(sent, ['report']);
  settle(80);
  handlers.get('session_compact')();
  settle(20);
  assert.deepEqual(sent, ['report', 'report', 'report']);
  await command('off', ctx);
  handlers.get('session_start')({}, ctx);
  settle(100);
  await command('on', ctx);
  handlers.get('session_start')({}, ctx);
  settle(20);
  assert.equal(sent.pop(), 'report');
  await command('80 per-window', ctx);
  settle(80);
  settle(90);
  handlers.get('session_compact')();
  settle(79);
  settle(80);
  await command('once 80 once', ctx);
  settle(80);
  settle(90);
  handlers.get('session_compact')();
  settle(85);
  assert.deepEqual(sent, ['report', 'report', 'report', 'per-window', 'per-window', 'once']);
});

test('picker returns to the right row after operations and cancellations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-trigger-picker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let run;
  extension({ on() {}, registerCommand(_, o) { run = o.handler; } }, join(dir, 'settings.json'));
  const actions = [
    ['No saved triggers', '\t'], ['> ledger: On', '\x14', '> ledger: Off', '\r'],
    ['first prompt', '\x1b'], ['> ledger: Off', '\x05'], ['> ledger: Off', '\x05'],
    ['> ledger: Off', '\x12'], ['> alpha: Off', '\x0c'], ['> copy: Off', '\x04'],
    ['> copy: Off', '\x04'], ['> alpha: Off', '\x04'], ['No saved triggers', '\x1b'],
  ];
  const inputs = ['ledger', '90', undefined, '95', 'alpha', 'copy'];
  const prompts = ['first prompt', 'edited prompt'];
  const confirmations = [false, true, true];
  const ctx = { hasUI: true, ui: {
    input: async () => inputs.shift(), select: async (_, options) => options[0], editor: async () => prompts.shift(), confirm: async () => confirmations.shift(),
    notify: (msg, level) => assert.notEqual(level, 'error', msg),
    custom: async factory => {
      let result, done = false;
      const frame = factory({ requestRender() {} }, { fg: (_, s) => s }, {
        matches: (data, key) => (data === '\x1b' && key === 'tui.select.cancel') || (data === '\r' && key === 'tui.select.confirm'),
      }, choice => { done = true; result = choice; });
      const [before, key, after, next] = actions.shift();
      assert.ok(frame.render(140).join('\n').includes(before));
      frame.handleInput(key);
      if (after) {
        assert.equal(done, false);
        assert.ok(frame.render(140).join('\n').includes(after));
        frame.handleInput(next);
      }
      assert.equal(done, true);
      return result;
    },
  } };
  await run('', ctx);
  assert.deepEqual(actions, []);
  actions.push(['No saved triggers', '\x1b']);
  await run('list', ctx);
  assert.deepEqual(actions, []);
});

test('linked legacy snippet follows rename and edits, and deletion does not send stale text', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-trigger-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context-threshold.json');
  const snippetsPath = join(dir, 'prompt-snippets.json');
  writeFileSync(snippetsPath, JSON.stringify({ 'Window summary': 'old text', Other: 'other text' }));
  const handlers = new Map(), sent = [], notices = [];
  let run, snippet;
  extension({ on: (name, fn) => handlers.set(name, fn), registerCommand: (_, o) => { run = o.handler; }, sendMessage: m => sent.push(m.content) }, path);
  registerSnippets({ registerCommand: (_, o) => { snippet = o.handler; } }, snippetsPath);
  const inputs = ['ledger', '90'];
  const keys = [['\t'], ['SUMMARY', '\x10', '\x1b', '\r'], ['\x1b']];
  const ctx = { hasUI: true, getContextUsage: () => ({ percent: 95 }), ui: {
    notify: (msg, level) => { assert.notEqual(level, 'error', msg); notices.push(msg); },
    input: async () => inputs.shift(), select: async (_, options) => options[1],
    editor: async () => 'new text', confirm: async (_, detail) => { assert.match(detail, /ledger/); return true; },
    custom: async factory => {
      let choice;
      const list = factory({ requestRender() {} }, { fg: (_, s) => s }, {
        matches: (data, key) => (data === '\x1b' && key === 'tui.select.cancel') || (data === '\r' && key === 'tui.select.confirm'),
      }, value => { choice = value; });
      for (const key of keys.shift()) {
        list.handleInput(key);
        if (key === '\x10') assert.match(list.render(120).join('\n'), /old text/);
      }
      return choice;
    },
  } };
  await run('list', ctx);
  assert.ok(JSON.parse(readFileSync(path, 'utf8')).triggers.ledger.snippetId);
  await snippet('rename "Window summary" "Renamed summary"', ctx);
  await snippet('edit "Renamed summary"', ctx);
  await run('status ledger', ctx);
  assert.match(notices.at(-1), /Snippet: Renamed summary[\s\S]*new text/);
  handlers.get('agent_settled')({}, ctx);
  assert.deepEqual(sent, ['new text']);
  await snippet('delete "Renamed summary"', ctx);
  await run('status ledger', ctx);
  assert.match(notices.at(-1), /Missing snippet/);
  handlers.get('session_start')({}, ctx);
  handlers.get('agent_settled')({}, ctx);
  assert.deepEqual(sent, ['new text']);
});

test('a stale snippet selection returns to source choice without saving a broken link', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-stale-snippet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context-threshold.json');
  const snippets = join(dir, 'prompt-snippets.json');
  writeFileSync(snippets, JSON.stringify({ Candidate: 'text' }));
  let run, panel = 0;
  extension({ on() {}, registerCommand: (_, o) => { run = o.handler; } }, path);
  const inputs = ['ledger', '90'];
  const choices = ['Use a saved snippet', 'Enter text'];
  const warnings = [];
  await run('list', { hasUI: true, ui: {
    input: async () => inputs.shift(), select: async () => choices.shift(), editor: async () => 'replacement',
    notify: (text, level) => { assert.notEqual(level, 'error', text); if (level === 'warning') warnings.push(text); },
    custom: async factory => {
      let selection;
      const frame = factory({ requestRender() {} }, { fg: (_, s) => s }, {
        matches: (key, action) => (key === '\r' && action === 'tui.select.confirm') || (key === '\x1b' && action === 'tui.select.cancel'),
      }, value => { selection = value; });
      if (panel === 1) rmSync(snippets);
      frame.handleInput(['\t', '\r', '\x1b'][panel++]);
      return selection;
    },
  } });
  const saved = JSON.parse(readFileSync(path, 'utf8')).triggers.ledger;
  assert.equal(saved.snippetId, undefined);
  assert.equal(saved.prompt, 'replacement');
  assert.match(warnings[0], /snippet is missing/);
});

test('an unreadable snippet store does not block plain text triggers or the trigger list', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bad-snippet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'context-threshold.json');
  writeFileSync(join(dir, 'prompt-snippets.json'), '{invalid');
  const trigger = { percent: 90, mode: 'window', enabled: true };
  writeFileSync(path, JSON.stringify({ version: 2, triggers: {
    linked: { ...trigger, prompt: '', snippetId: 'missing' }, plain: { ...trigger, prompt: 'plain text' },
  } }));
  let run, delivery;
  const handlers = new Map(), warnings = [], sent = [];
  extension({ on: (name, fn) => handlers.set(name, fn), registerCommand: (_, o) => { run = o.handler; },
    sendMessage: m => { delivery = m; sent.push(m.content); },
  }, path);
  const ctx = { hasUI: true, getContextUsage: () => ({ percent: 95 }), ui: {
    notify: (text, level) => { assert.notEqual(level, 'error', text); if (level === 'warning') warnings.push(text); },
    custom: async factory => {
      const frame = factory({}, { fg: (_, s) => s }, { matches: (_, action) => action === 'tui.select.cancel' }, () => {});
      assert.match(frame.render(140).join('\n'), /Snippet store unavailable/);
      frame.handleInput('\x1b');
    },
  } };
  await run('list', ctx);
  handlers.get('agent_settled')({}, ctx);
  handlers.get('agent_end')({ messages: [{ ...delivery, role: 'custom' }, { role: 'assistant', stopReason: 'stop' }] });
  handlers.get('agent_settled')({}, ctx);
  handlers.get('agent_settled')({}, ctx);
  assert.deepEqual(sent, ['plain text']);
  assert.deepEqual(warnings, ['linked: Snippet store unavailable. Trigger not sent.']);
});

test('reload and pause/resume preserve progress; lock failure leaves settings unchanged', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-trigger-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'store.json');
  const branch = [], sent = [], errors = [];
  const ctx = { sessionManager: { getBranch: () => branch }, getContextUsage: () => ({ percent: 95 }), ui: { notify: (msg, level) => { if (level === 'error') errors.push(msg); } } };
  let acknowledge = true;
  let stopReason = 'stop';
  let lateResponse;
  function init() {
    const handlers = new Map();
    let run;
    extension({ on: (name, fn) => handlers.set(name, fn), registerCommand: (_, o) => { run = o.handler; }, appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }), sendMessage: message => { sent.push(message.content); if (acknowledge) { const response = { role: 'assistant', stopReason }; branch.push({ ...message, type: 'custom_message' }); handlers.get('agent_end')({ messages: [response] }, ctx); lateResponse = response; } } }, path);
    handlers.get('session_start')({}, ctx);
    return { run: args => run(args, ctx), settle: (event = {}) => { if (lateResponse) { branch.push({ type: 'message', message: lateResponse }); lateResponse = undefined; } handlers.get('agent_settled')(event, ctx); } };
  }
  let app = init();
  await app.run('add ledger 90 report');
  app.settle();
  app.settle();
  await app.run('off ledger');
  await app.run('on ledger');
  app = init();
  app.settle();
  assert.deepEqual(sent, ['report']);
  branch.push({ type: 'compaction' });
  app = init();
  app.settle();
  assert.deepEqual(sent, ['report', 'report']);
  app.settle();
  const original = readFileSync(path, 'utf8');
  const lock = new DatabaseSync(`${path}.lock.sqlite`);
  try {
    lock.exec('BEGIN IMMEDIATE');
    await app.run('off ledger');
    assert.match(errors.at(-1), /locked/);
    assert.equal(readFileSync(path, 'utf8'), original);
  } finally { lock.close(); }
  await app.run('add single once 90 once');
  acknowledge = false;
  app.settle();
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).triggers.single.enabled, true);
  const rival = init();
  rival.settle();
  assert.equal(sent.filter(text => text === 'once').length, 1);
  app.settle(); // No receipt: keep the claim and do not resend.
  rival.settle();
  assert.equal(sent.filter(text => text === 'once').length, 1);
  app.settle({ aborted: true }); // No matching assistant message is needed.
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).triggers.single.enabled, true);
  app.settle();
  app.settle();
  assert.equal(sent.filter(text => text === 'once').length, 1);
  acknowledge = true;
  stopReason = 'stop';
  rival.settle();
  rival.settle();
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).triggers.single.enabled, false);
  assert.equal(sent.filter(text => text === 'once').length, 2);
});
