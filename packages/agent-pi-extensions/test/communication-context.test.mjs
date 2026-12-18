import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createScheduler } from '../communication/scheduler.ts';
import { openWorkspace } from '../communication/sqlite.ts';

test('live requests ignore saved windows and old pending rows without splitting a large exchange', async t => {
  const live = new Set();
  const { scheduler, room, calls, o } = setup(t, ['A'], { preferences: {
    live, runs: () => 6, timeoutMs: () => 30000, listOrder: () => false,
  } });
  scheduler.setContext('old', room, 'A', { action: 'window', size: 1 });
  o.send('before', room, 'before');
  await scheduler.resume();
  assert.deepEqual(calls, []);
  const messages = Array.from({ length: 130 }, (_, i) => `new-${i}`);
  for (const text of messages) live.add(o.send(text, room, text));
  await scheduler.resume();
  await scheduler.resume();
  assert.deepEqual(calls, [['A', messages]]);
});

function setup(t, actors = ['A'], limits, path = ':memory:') {
  const host = openWorkspace(path, 'O');
  t.after(() => host.close());
  for (const id of ['O', 'A', 'B']) host.workspace.register(id, id);
  const [o, a, b] = ['O', 'A', 'B'].map(id => host.workspace.bind(id));
  const room = o.create('main', 'Main', ['O', 'A', 'B']);
  const calls = [];
  const models = new Map(actors.map(id => [id, turn => {
    assert.equal(turn.setContext, undefined);
    assert.equal(turn.context, undefined);
    calls.push([turn.actor, turn.messages.map(m => m.text)]);
  }]));
  const scheduler = createScheduler(host, models, limits);
  return { host, scheduler, room, calls, o, a, b, models };
}

test('per-model windows preserve oldest-first input receipts and leave child settings alone', async t => {
  const { scheduler, room, o, calls, host } = setup(t, ['A', 'B']);
  scheduler.setContext('small', room, 'A', { action: 'window', size: 1 });
  scheduler.setContext('large', room, 'B', { action: 'window', size: 8 });
  const ids = ['one', 'two', 'three'].map(text => o.send(text, room, text));
  await scheduler.resume();
  assert.deepEqual(calls, [['A', ['one']], ['B', ['one', 'two', 'three']], ['A', ['two']], ['A', ['three']]]);
  assert.deepEqual(host.runs.history().map(r => r.inputs), [[ids[0]], ids, [ids[1]], [ids[2]]]);
  const child = o.create('child', 'Child', ['O', 'A'], room);
  assert.equal(scheduler.context(child, 'A').window, 32);
  o.send('new', child, 'new');
  await scheduler.send('next', child, 'next');
  assert.deepEqual(calls.at(-1), ['A', ['new', 'next']]);
});

test('exclusions precede window selection and do not consume receipts or remove deliveries', async t => {
  const { scheduler, room, a, b, o, host, calls } = setup(t, ['A'], { messages: 2 });
  for (const author of ['A', 'B', 'O']) scheduler.setContext(`exclude-${author}`, room, 'A', { action: 'exclude', author });
  const one = o.send('one', room, 'one');
  a.send('self', room, 'self');
  const other = b.send('other', room, 'other');
  const two = o.send('two', room, 'two');
  await scheduler.resume();
  assert.equal(scheduler.status().remaining, 6);
  assert.deepEqual(scheduler.status().pending, []);
  assert.equal(scheduler.context(room, 'A').omitted, 3);
  assert.equal(a.open(room).length, 4);
  scheduler.setContext('include', room, 'A', { action: 'include', author: 'O' });
  assert.equal(scheduler.context(room, 'A').byAuthor.B, 1);
  assert.deepEqual(calls, []);
  await scheduler.resume();
  assert.deepEqual(calls, [['A', ['one', 'two']]]);
  assert.deepEqual(host.runs.history()[0].inputs, [one, two]);
  scheduler.setContext('reset', room, 'A', { action: 'reset' });
  await scheduler.resume();
  assert.deepEqual(host.runs.history()[1].inputs, [other, two]);
  assert.deepEqual(scheduler.status().pending, []);
  assert.equal(a.open(room).length, 4);
});

test('policy changes during a turn affect only subsequent requests', async t => {
  const { host, room, b } = setup(t);
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const calls = [];
  const scheduler = createScheduler(host, new Map([['A', async turn => {
    started(); await gate; calls.push(turn.messages.map(m => m.text));
  }]]));
  b.send('first', room, 'first');
  const running = scheduler.resume();
  await ready;
  scheduler.setContext('change', room, 'A', { action: 'exclude', author: 'B' });
  const next = scheduler.send('second', room, 'second');
  release();
  await Promise.all([running, next]);
  assert.deepEqual(calls, [['first'], ['second']]);
  assert.equal(scheduler.context(room, 'A').omitted, 0);
});

test('invalid settings do not write and reset cannot introduce an undelivered message', async t => {
  const { host, room, scheduler, calls, a } = setup(t, ['A'], { messages: 3 });
  assert.equal(a.setContext, undefined);
  const before = host.workspace.history();
  for (const size of [0, 1.5, 4, NaN, '2']) assert.throws(() => scheduler.setContext('bad', room, 'A', { action: 'window', size }));
  for (const [id, actor] of [[room, 'O'], [room, 'B'], ['missing', 'A']]) {
    assert.throws(() => scheduler.setContext('bad', id, actor, { action: 'reset' }));
  }
  assert.throws(() => scheduler.setContext('bad', room, 'A', { action: 'exclude', author: 'unknown' }));
  assert.deepEqual(host.workspace.history(), before);
  await scheduler.send('hidden', room, 'hidden', ['B']);
  scheduler.setContext('reset', room, 'A', { action: 'reset' });
  await scheduler.send('public', room, 'public');
  await scheduler.resume();
  assert.deepEqual(calls, [['A', ['public']]]);
});

test('restart restores policy and pending work without starting a provider', async t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-context-'));
  const path = join(root, 'workspace.db');
  const first = openWorkspace(path, 'O');
  try {
    for (const id of ['O', 'A', 'B']) first.workspace.register(id, id);
    const o = first.workspace.bind('O');
    const room = o.create('main', 'Main', ['O', 'A', 'B']);
    const scheduler = createScheduler(first, new Map([['A', () => {}]]));
    scheduler.setContext('window', room, 'A', { action: 'window', size: 1 });
    scheduler.setContext('filter', room, 'A', { action: 'exclude', author: 'B' });
    first.workspace.setDelivery('rule', room, 'B', 'A', 'allow');
    first.workspace.bind('B').send('omitted', room, 'omitted');
    await scheduler.send('new', room, 'new');
  } finally { first.close(); }
  const { scheduler, calls, room } = setup(t, ['A'], undefined, path);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(scheduler.status().state, 'paused');
  assert.deepEqual(scheduler.context(room, 'A'), { window: 1, excluded: ['B'], omitted: 1, byAuthor: { B: 1 } });
  assert.deepEqual(calls, []);
  await scheduler.resume();
  assert.deepEqual(calls, [['A', ['new']]]);
});
