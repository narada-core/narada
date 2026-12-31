import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createScheduler } from '../communication/scheduler.ts';
import { openWorkspace } from '../communication/sqlite.ts';

function setup(t, adapters, limits, path = ':memory:') {
  const host = openWorkspace(path, 'O');
  t.after(() => host.close());
  for (const actor of ['O', 'A', 'B']) host.workspace.register(`register-${actor}`, actor);
  const operator = host.workspace.bind('O');
  const main = operator.create('main', 'Main', ['O', 'A', 'B']);
  const models = new Map(Object.entries(adapters));
  return { host, main, operator, models, scheduler: createScheduler(host, models, limits) };
}

const texts = rows => rows.map(row => row.text);

test('models disagree, discuss in a linked room, then publish only the conclusion in Main', async t => {
  const inputs = [];
  let pair;
  function model(turn) {
    const { actor, room, messages } = turn;
    inputs.push([actor, room, texts(messages)]);
    if (room === main && actor === 'A' && messages.length === 1) turn.send(main, 'yes');
    if (room === main && actor === 'B' && messages.length === 2) {
      turn.send(main, 'no');
      pair = turn.create('Review', ['A', 'B']);
      turn.send(pair, 'private question');
    }
    if (room === pair && actor === 'A') turn.send(pair, 'private answer');
    if (room === pair && actor === 'B') turn.send(main, 'conclusion');
  }
  const { main, operator, host, scheduler } = setup(t, { A: model, B: model });
  await scheduler.resume();
  await scheduler.send('ask', main, 'question');
  assert.deepEqual(texts(operator.open(main)), ['question', 'yes', 'no', 'conclusion']);
  assert.throws(() => operator.open(pair), /unavailable/);
  assert.deepEqual(inputs.filter(([, room]) => room === pair), [
    ['A', pair, ['private question']], ['B', pair, ['private question', 'private answer']],
  ]);
  assert.doesNotMatch(JSON.stringify(inputs.filter(([, room]) => room === main)), /private/);
  assert.deepEqual(host.runs.history().map(r => r.status), ['completed', 'completed', 'silent', 'completed', 'completed', 'silent']);
  assert.deepEqual(scheduler.status().pending, []);
});

test('pause combines pending deliveries, caps input size, and excludes own and inaccessible messages', async t => {
  const seen = [];
  const record = turn => { seen.push([turn.actor, texts(turn.messages)]); };
  const { scheduler, operator, main, host } = setup(t, { A: record, B: record }, { messages: 2 });
  const solo = operator.create('solo', 'Notes', ['O'], main);
  const pair = operator.create('pair', 'Pair', ['O', 'B'], main);
  await scheduler.send('note', solo, 'not for models');
  for (const text of ['one', 'two', 'three']) await scheduler.send(text, main, text);
  await scheduler.send('private', pair, 'only B');
  assert.deepEqual(scheduler.status().pending.map(job => job.count), [3, 3, 1]);
  assert.equal(host.runs.history().length, 0);
  await scheduler.resume();
  assert.deepEqual(seen, [
    ['A', ['one', 'two']], ['B', ['one', 'two']], ['A', ['two', 'three']],
    ['B', ['two', 'three']], ['B', ['only B']],
  ]);
  assert.equal(scheduler.status().state, 'idle');
  assert.ok(host.runs.history().every(run => run.status === 'silent' && run.inputs.length <= 2));
});

test('new rooms, self messages and duplicate operator sends cannot reset the six-run limit', async t => {
  const order = [];
  const loop = turn => {
    order.push(turn.actor);
    const child = turn.create('Next', ['A', 'B']);
    turn.send(child, 'continue');
    const solo = turn.create('Notes', [turn.actor]);
    turn.send(solo, 'self');
  };
  const { scheduler, main } = setup(t, { A: loop, B: loop });
  await scheduler.resume();
  const publication = await scheduler.send('ask', main, 'go');
  assert.deepEqual(order, ['A', 'B', 'A', 'B', 'A', 'B']);
  assert.equal(scheduler.status().state, 'limit');
  assert.equal(scheduler.status().pending.length, 2);
  assert.equal(await scheduler.send('ask', main, 'go'), publication);
  assert.equal(order.length, 6);
  await scheduler.resume();
  assert.equal(order.length, 12);
  await scheduler.send('again', main, 'go');
  assert.equal(order.length, 18);
});

test('completed proposals retain their disposition, unlike input denial', async t => {
  const { host, scheduler, main } = setup(t, { A: turn => turn.messages.at(-1).text });
  await scheduler.resume();
  for (const text of ['publication denied', 'discarded', 'held', 'denied']) await scheduler.send(text, main, text);
  assert.deepEqual(host.runs.history().map(({ status, reason }) => [status, reason]), [
    ['completed', 'denied'], ['completed', 'discarded'], ['completed', 'held'], ['silent', 'denied'],
  ]);
});

test('progress refreshes only the active operation of the current participant', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const live = new Set(), turns = new Map();
  const stall = turn => { turns.set(turn.actor, turn); return new Promise(() => {}); };
  const { scheduler, main, operator } = setup(t, { A: stall, B: stall }, { preferences: {
    live, parallel: () => true, runs: () => 2, listOrder: () => true,
    timeoutMs: () => 10000, compactionTimeoutMs: () => 20000,
  } });
  live.add(operator.send('input', main, 'question'));
  const work = scheduler.resume();
  await new Promise(resolve => setImmediate(resolve));
  const a = turns.get('A'), b = turns.get('B');
  const response = a.startActivity('response');
  t.mock.timers.tick(9000);
  response();
  t.mock.timers.tick(2000);
  assert.equal(a.signal.aborted, false);
  assert.equal(b.signal.reason.message, 'Turn timed out');
  const summary = a.startActivity('compaction');
  t.mock.timers.tick(19000);
  summary();
  t.mock.timers.tick(19000);
  assert.equal(a.signal.aborted, false);
  response(); // Obsolete response activity must not extend the summary deadline.
  t.mock.timers.tick(1001);
  assert.equal(a.signal.reason.message, 'Compaction timed out');
  await work;
  summary();
  assert.throws(() => a.send(main, 'late'));
});

test('failure, action limit and timeout release the next turn and revoke late writes', async t => {
  let late;
  const { scheduler, main, host, operator } = setup(t, {
    A(turn) {
      switch (turn.messages.at(-1).text) {
        case 'throw': throw Error('provider failed');
        case 'limit': turn.list(); turn.send(main, 'over budget'); break;
        case 'timeout': late = turn; return new Promise(() => {});
      }
    },
    B() {},
  }, { actions: 1, timeoutMs: 100 });
  await scheduler.resume();
  for (const text of ['throw', 'limit', 'timeout']) await scheduler.send(text, main, text);
  assert.deepEqual(host.runs.history().map(run => run.status), ['failed', 'silent', 'failed', 'silent', 'failed', 'silent']);
  assert.equal(late.signal.aborted, true);
  assert.throws(() => late.send(main, 'late'), /timed out/);
  assert.deepEqual(texts(operator.open(main)), ['throw', 'limit', 'timeout']);
});

test('pause stops the active adapter, preserves other work and never runs two turns together', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { scheduler, main, host } = setup(t, {
    A(turn) { started(turn); return new Promise(() => {}); }, B() {},
  });
  await scheduler.resume();
  const send = scheduler.send('question', main, 'hello');
  const active = await ready;
  assert.equal(scheduler.status().state, 'running');
  await assert.rejects(scheduler.resume(), /busy/);
  await scheduler.pause();
  await send;
  assert.equal(active.signal.aborted, true);
  assert.equal(scheduler.status().state, 'paused');
  assert.deepEqual(scheduler.status().pending, [{ actor: 'B', room: main, count: 1 }]);
  await scheduler.resume();
  assert.deepEqual(host.runs.history().map(r => r.status), ['abandoned', 'silent']);
});

test('operator sends during a run wait for the current turn and use a fresh input snapshot', async t => {
  let started, finish;
  const ready = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const seen = [];
  const { scheduler, main, host } = setup(t, {
    async A(turn) {
      seen.push(texts(turn.messages));
      started();
      await gate;
    },
  });
  await scheduler.resume();
  const first = scheduler.send('one', main, 'first');
  await ready;
  const second = scheduler.send('two', main, 'second');
  const third = scheduler.send('three', main, 'third');
  assert.deepEqual(host.runs.history().map(run => run.status), ['running']);
  finish();
  await Promise.all([first, second, third]);
  assert.deepEqual(seen, [['first'], ['first', 'second', 'third']]);
  assert.deepEqual(scheduler.status().pending, []);
});

test('restart requires review and explicit resume, and does not repeat a consumed input', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-scheduler-'));
  const path = join(root, 'session.db');
  const first = openWorkspace(path, 'O');
  for (const actor of ['O', 'A', 'B']) first.workspace.register(actor, actor);
  const operator = first.workspace.bind('O');
  const main = operator.create('main', 'Main', ['O', 'A', 'B']);
  const publication = operator.send('ask', main, 'question');
  const run = first.runs.start('A', main, [publication]);
  first.close();
  const calls = [];
  const record = turn => { calls.push(turn.actor); };
  const host = openWorkspace(path, 'O');
  t.after(() => { host.close(); rmSync(root, { recursive: true, force: true }); });
  const scheduler = createScheduler(host, new Map([['A', record], ['B', record]]));
  assert.equal(scheduler.status().state, 'review');
  await assert.rejects(scheduler.resume(), /Review/);
  host.runs.finish(run, 'abandoned');
  assert.equal(scheduler.status().state, 'paused');
  assert.deepEqual(calls, []);
  await scheduler.resume();
  assert.deepEqual(calls, ['B']);
});
