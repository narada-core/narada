import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import register from '../extensions/readiness.ts';
import { activities, readiness } from '../extensions/readiness-client.ts';
import threshold from '../extensions/on-context-threshold.ts';
import repeat from '../extensions/repeat-turns.ts';
import queue from '../extensions/work-queue.ts';

function harness(t, first = true) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100 });
  const events = new EventEmitter(), handlers = new EventEmitter(), commands = {}, notices = [], statuses = {}, entries = [], sent = [];
  const ctx = { hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getBranch: () => entries, getSessionId: () => 'session' },
    ui: { notify: text => notices.push(text), setStatus: (key, value) => { statuses[key] = value; },
      select: (_, labels) => labels.at(-1), confirm: () => false } };
  const pi = { events, on: (key, fn) => handlers.on(key, fn), registerCommand: (key, spec) => { commands[key] = args => spec.handler(args, ctx); },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: text => sent.push(text), sendMessage: message => sent.push(message.content) };
  const fire = key => handlers.emit(key, {}, ctx);
  if (first) register(pi);
  const begin = activities(pi);
  if (!first) register(pi);
  fire('session_start');
  t.after(() => fire('session_shutdown'));
  return { pi, begin, gate: readiness(pi, 'Schedule'), fire, ctx, sent, commands, notices, statuses, tick: n => t.mock.timers.tick(n) };
}

for (const first of [true, false]) test(`all six conditions, both load orders (readiness first: ${first})`, t => {
  const { begin, gate, fire, ctx, statuses } = harness(t, first);
  for (const kind of ['private conversation', 'participant compaction', 'response retry']) begin(kind, 'B');
  assert.ok(gate.ready(ctx));
  const done = ['public response', 'automatic exchange', 'publication'].map(kind => begin(kind, 'A'));
  ctx.isIdle = () => false;
  ctx.hasPendingMessages = () => true;
  fire('session_before_compact');
  assert.equal(gate.ready(ctx), false);
  for (const label of ['Main busy', 'Main input pending', 'Main compaction', 'public response', 'automatic exchange', 'publication']) assert.ok(statuses.readiness.includes(label));
  ctx.isIdle = () => true;
  fire('session_compact_failed');
  for (const finish of done) { assert.equal(gate.ready(ctx), false); finish(); }
  assert.equal(gate.ready(ctx), false);
  ctx.hasPendingMessages = () => false;
  assert.ok(gate.reserve(ctx));
  assert.equal(statuses.readiness, undefined);
});

test('a conflicting or duplicate readiness decision cannot grant a reservation', () => {
  for (const decisions of [[false, true], [true, false], [true, true]]) {
    const events = new EventEmitter();
    let outstanding = 0;
    for (const allowed of decisions) events.on('narada:readiness', check => {
      if (allowed && check.reserve) outstanding++;
      check.reply(allowed, allowed && check.reserve ? () => outstanding-- : undefined);
    });
    const gate = readiness({ events }, 'Schedule');
    assert.equal(gate.ready({}), false);
    assert.equal(gate.reserve({}), undefined);
    assert.equal(outstanding, 0);
  }
});

test('a silent or late responder cannot grant permission or retain a ticket', async () => {
  const events = new EventEmitter();
  let released = 0;
  events.on('narada:readiness', check => queueMicrotask(() => {
    if (check.reserve) check.reply(true, () => released++);
    else check.reply(false);
  }));
  const gate = readiness({ events }, 'Schedule');
  assert.equal(gate.ready({}), false);
  assert.equal(gate.reserve({}), undefined);
  await Promise.resolve();
  assert.equal(released, 1);
  const opaque = { events: { emit() {} }, getCommands: () => [{ name: 'readiness' }] };
  assert.equal(readiness(opaque, 'Repeat').ready({}), false);
  opaque.getCommands = () => [];
  assert.equal(readiness(opaque, 'Repeat').ready({}), true);
  assert.equal(readiness(opaque, 'Repeat').ready({ isIdle: () => false }), false);
});

test('a claimed late reply blocks standalone fallback and a competing grant on a void bus', async () => {
  let competing = false, released = 0;
  const gate = readiness({ getCommands: () => [], events: { emit(_, check) {
    const reply = check.claim();
    queueMicrotask(() => reply(false));
    if (competing) check.reply(true, () => released++);
  } } }, 'Queue');
  assert.equal(gate.ready({}), false);
  competing = true;
  assert.equal(gate.reserve({}), undefined);
  assert.equal(released, 1);
  await Promise.resolve();
});

test('an activity query cannot modify the owner registry or its operations', t => {
  const { pi, begin, gate, ctx } = harness(t);
  const end = begin('publication', 'A');
  pi.events.emit('narada:activity-query', (_, active) => {
    assert.ok(Object.isFrozen([...active][0]));
    active.clear();
  });
  assert.equal(gate.ready(ctx), false);
  end();
  assert.ok(gate.ready(ctx));
});

test('simultaneous sources reserve one input; old releases cannot remove a new ticket', t => {
  const { pi, ctx, gate, fire } = harness(t);
  const other = readiness(pi, 'Repeat');
  const old = gate.reserve(ctx);
  assert.equal(other.reserve(ctx), undefined);
  fire('agent_start');
  const current = other.reserve(ctx);
  old();
  assert.equal(gate.ready(ctx), false);
  current();
  assert.ok(gate.ready(ctx));
});

test('reconciliation restores missing starts and ends, retains silence and requires confirmation', async t => {
  const { pi, ctx, gate, notices, tick, commands } = harness(t);
  const owner = {}, op = { owner, kind: 'publication' }, live = new Set([op]);
  const respond = report => report(owner, live);
  pi.events.on('narada:activity-query', respond);
  assert.equal(gate.ready(ctx), false);
  live.clear(); tick(1000);
  assert.ok(gate.ready(ctx));
  live.add(op); tick(1000);
  pi.events.off('narada:activity-query', respond);
  tick(2000);
  assert.equal(notices.filter(text => text.includes('Cannot confirm')).length, 1);
  await commands.readiness('');
  assert.equal(gate.ready(ctx), false);
  ctx.ui.confirm = () => true;
  await commands.readiness('');
  pi.events.on('narada:activity-query', respond);
  assert.ok(gate.ready(ctx));
  live.add({ owner, kind: 'publication' });
  assert.equal(gate.ready(ctx), false);
});

test('a warning does not change the gate, reset on a reason change, or force a submission', async t => {
  const { ctx, gate, notices, commands, begin, sent, tick, fire } = harness(t);
  await commands.readiness('');
  assert.match(notices.at(-1), /30 min/);
  await commands.readiness('warn 1'); fire('session_start');
  const end = begin('public response');
  gate.ready(ctx); tick(30000);
  const post = begin('publication'); end(); tick(30000);
  assert.match(notices.at(-1), /waited 1 min: publication/);
  tick(60000);
  assert.equal(notices.filter(n => n.includes('waited')).length, 1);
  assert.equal(gate.ready(ctx), false);
  assert.deepEqual(sent, []);
  post(); assert.ok(gate.ready(ctx));
});

test('repeat waits for publication, not private work or a response retry', async t => {
  const { pi, ctx, commands, begin, sent, tick } = harness(t);
  repeat(pi);
  begin('private conversation'); begin('response retry');
  const delivered = begin('publication');
  await commands.repeat('2 check');
  await new Promise(setImmediate);
  assert.deepEqual(sent, []);
  ctx.hasPendingMessages = () => true;
  delivered(); tick(250); assert.deepEqual(sent, []);
  ctx.hasPendingMessages = () => false;
  tick(250);
  assert.equal(sent.length, 1);
});

test('threshold waits without a lock and rechecks context before delivery', async t => {
  const { pi, begin, ctx, tick, sent, fire, commands } = harness(t);
  const dir = mkdtempSync(join(tmpdir(), 'ready-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  threshold(pi, join(dir, 'triggers.json'));
  ctx.getContextUsage = () => ({ percent: 60 });
  await commands['on-context-threshold']('every 20 report');
  const end = begin('automatic exchange');
  fire('agent_settled'); tick(500); assert.deepEqual(sent, []);
  ctx.getContextUsage = () => ({ percent: 10 }); end(); tick(250);
  assert.deepEqual(sent, []);
  ctx.getContextUsage = () => ({ percent: 60 }); fire('agent_settled');
  assert.deepEqual(sent, ['report']);
});

test('work queue wakes after a participant completes without another Main settlement', async t => {
  const { pi, begin, ctx, sent, fire, tick } = harness(t);
  let add;
  pi.registerShortcut = (_, spec) => { add = spec.handler; };
  queue(pi); fire('session_start');
  ctx.ui.getEditorText = () => 'queued'; ctx.ui.setEditorText = () => {};
  const finish = begin('public response');
  add(ctx); await new Promise(setImmediate);
  assert.deepEqual(sent, []);
  finish(); tick(250); await new Promise(setImmediate);
  assert.deepEqual(sent, ['queued']);
});
