import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWorkspace } from '../communication/domain.ts';
import { openWorkspace } from '../communication/sqlite.ts';
import { participant } from '../communication/model.ts';
import { createScheduler } from '../communication/scheduler.ts';

function setup(workspace = createWorkspace('O')) {
  for (const id of ['O', 'A', 'B']) workspace.register(id, id);
  const [o, a, b] = ['O', 'A', 'B'].map(id => workspace.bind(id));
  const main = o.create('main', 'Main', ['O', 'A', 'B']);
  return { workspace, o, a, b, main };
}
function delivered(workspace, publication) {
  return workspace.history().flatMap(batch => batch.events)
    .filter(e => e.type === 'message.delivered' && e.publication === publication).map(e => e.recipient);
}

test('rules are directional, room-specific and independent of membership windows', () => {
  const { workspace, o, a, b, main } = setup();
  const child = a.create('child', 'Child', ['A', 'B'], main);
  assert.equal(a.setDelivery, undefined);
  assert.equal(a.deliveryRules, undefined);
  a.send('first', main, 'before');
  workspace.setDelivery('deny', main, 'A', 'B', 'deny');
  const denied = a.send('next', main, 'after');
  assert.deepEqual(delivered(workspace, denied), ['O', 'A']);
  assert.deepEqual(b.open(main).map(m => m.text), ['before']);
  assert.deepEqual(delivered(workspace, b.send('reply', main, 'reply')), ['O', 'A', 'B']);
  assert.deepEqual(delivered(workspace, o.send('operator', main, 'hello')), ['O', 'A', 'B']);
  assert.deepEqual(delivered(workspace, a.send('linked', child, 'hi')), ['A', 'B']);
  b.leave('leave', main);
  assert.equal(workspace.deliveryRules(main)[0].active, false);
  workspace.setDelivery('allow', main, 'O', 'B', 'allow');
  assert.throws(() => o.send('absent', main, 'test', ['B']), /unavailable/);
  o.invite('invite', main, 'B');
  assert.deepEqual(delivered(workspace, a.send('joined', main, 'after rejoin')), ['O', 'A']);
  workspace.setDelivery('reset', main, 'A', 'B', 'reset');
  assert.equal(a.send('next', main, 'after'), denied);
  a.send('last', main, 'after reset');
  assert.deepEqual(b.open(main).map(m => m.text), ['after reset']);
});

test('selections are atomic, canonical on retry, and do not apply to later sends or republication', () => {
  const { workspace, main, o } = setup();
  const pub = o.send('first', main, 'first', ['B', 'A']);
  workspace.setDelivery('deny', main, 'O', 'B', 'deny');
  assert.equal(o.send('first', main, 'first', ['A', 'B']), pub);
  for (const ids of [undefined, ['A']]) assert.throws(() => o.send('first', main, 'first', ids), /reused/);
  const before = workspace.history();
  for (const ids of [[], null, 'A', ['A', ''], ['A', 'A'], ['O'], ['A', 'X'], ['A', 'B']]) {
    assert.throws(() => o.send('same', main, 'select', ids), /recipient/i);
  }
  for (const args of [[main, 'O', 'O', 'deny'], [main, 'A', 'X', 'allow'], [main, 'A', 'B', 'bad'], ['?', 'A', 'B', 'deny']]) {
    assert.throws(() => workspace.setDelivery('bad', ...args));
  }
  assert.throws(() => workspace.setDelivery('deny', main, 'O', 'B', 'reset'), /reused/);
  assert.deepEqual(workspace.history(), before);
  const msg = o.open(main)[0].message;
  assert.deepEqual(delivered(workspace, o.republish('again', main, msg)), ['O', 'A']);
  workspace.setDelivery('allow', main, 'O', 'B', 'allow');
  assert.deepEqual(delivered(workspace, o.send('same', main, 'select', ['A'])), ['O', 'A']);
  assert.deepEqual(delivered(workspace, o.republish('target', main, msg, ['B'])), ['O', 'B']);
  assert.deepEqual(delivered(workspace, o.send('normal', main, 'normal')), ['O', 'A', 'B']);
});

test('only delivered messages schedule turns; model selections cannot override a denial', async t => {
  const host = openWorkspace(':memory:', 'O');
  t.after(() => host.close());
  const { workspace, main, o, b } = setup(host.workspace);
  const scheduler = createScheduler(host, new Map([
    ['A', participant(async (_, input) => JSON.stringify([{ send: 'answer', recipients: [JSON.parse(input).messages.at(-1).text] }]))],
    ['B', () => assert.fail('B must not run')],
  ]));
  workspace.setDelivery('deny', main, 'A', 'B', 'deny');
  await scheduler.send('one', main, 'O', ['A']);
  assert.deepEqual(scheduler.status().pending, [{ actor: 'A', room: main, count: 1 }]);
  await scheduler.resume();
  await scheduler.send('two', main, 'B', ['A']);
  assert.deepEqual(host.runs.history().map(r => [r.actor, r.status]), [['A', 'completed'], ['A', 'failed']]);
  assert.deepEqual(o.open(main).map(m => m.text), ['O', 'answer', 'B']);
  assert.deepEqual(b.open(main), []);
});

test('two SQLite handles use committed rules; rollback and restart preserve receipts and retries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-delivery-'));
  const path = join(dir, 'workspace.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = openWorkspace(path, 'O'), second = openWorkspace(path, 'O'), db = new DatabaseSync(path);
  let pub, main;
  try {
    ({ main } = setup(first.workspace));
    const o = second.workspace.bind('O');
    pub = o.send('selected', main, 'first', ['B']);
    db.exec(`CREATE TRIGGER fail_write AFTER INSERT ON chat_batches BEGIN SELECT RAISE(FAIL, 'write failed'); END`);
    assert.throws(() => first.workspace.setDelivery('deny', main, 'O', 'B', 'deny'), /write failed/);
    assert.deepEqual(second.workspace.deliveryRules(main), []);
    assert.equal(db.prepare('SELECT version FROM chat_identity').get().version, 1);
    db.exec('DROP TRIGGER fail_write');
    first.workspace.setDelivery('deny', main, 'O', 'B', 'deny');
    assert.equal(db.prepare('SELECT version FROM chat_identity').get().version, 2);
    o.send('next', main, 'second');
  } finally { db.close(); second.close(); first.close(); }
  const restored = openWorkspace(path, 'O');
  try {
    const { workspace } = restored;
    assert.deepEqual(workspace.deliveryRules(main), [{ author: 'O', recipient: 'B', action: 'deny', active: true }]);
    assert.equal(workspace.bind('O').send('selected', main, 'first', ['B']), pub);
    assert.deepEqual(workspace.bind('B').open(main).map(m => m.text), ['first']);
    assert.deepEqual(workspace.bind('A').open(main).map(m => m.text), ['second']);
  } finally { restored.close(); }
});
