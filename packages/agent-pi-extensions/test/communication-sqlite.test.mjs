import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openWorkspace } from '../communication/sqlite.ts';

function temporaryWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-replay-'));
  const path = join(dir, 'workspace.sqlite');
  const handles = new Set();
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const handle = openWorkspace(path, 'O');
    handles.add(handle);
    return { ...handle, close() { handle.close(); handles.delete(handle); } };
  }
  return { path, open };
}

const participants = ['O', 'A', 'B', 'C'];
function seed(workspace) {
  for (const id of participants) workspace.register(`register-${id}`, id);
  const o = workspace.bind('O');
  const main = o.create('main', 'Main', ['O', 'A', 'B']);
  const question = o.send('ask', main, 'Question?');
  return { o, a: workspace.bind('A'), b: workspace.bind('B'), main, question };
}

function snapshot({ workspace, runs }) {
  const views = participants.map(id => {
    const actor = workspace.bind(id);
    return actor.list().map(room => ({ room, rows: actor.open(room.id) }));
  });
  const observed = workspace.observed().map(room => ({ room, rows: workspace.inspect(room.id) }));
  const combined = workspace.combined(views[0].map(v => v.room.id), observed.map(v => v.room.id));
  return { views, observed, combined, history: workspace.history(), runs: runs.history() };
}

test('reopen reproduces all views, membership windows and receipts without new events or runs', t => {
  const { open, path } = temporaryWorkspace(t);
  const first = open();
  const { workspace, runs } = first;
  const { o, a, b, main, question } = seed(workspace);
  const pair = a.create('pair', 'Pair', ['A', 'B'], main);
  const notes = a.create('notes', 'Notes', ['A'], pair);
  a.send('private', notes, 'my note');
  a.send('idea', pair, 'idea');
  a.republish('share', main, a.open(pair)[0].message);
  workspace.setObservation('grant', pair, true);
  workspace.setObservation('grant-notes', notes, true);
  workspace.setObservation('revoke-notes', notes, false);
  b.leave('leave', main);
  o.send('absent', main, 'not for B');
  o.invite('rejoin', main, 'B');
  b.send('reply', main, 'back');
  runs.finish(runs.start('A', main, [question]), 'silent');
  const expected = snapshot(first);
  first.close();
  assert.throws(() => openWorkspace(path, 'B'), /operator mismatch/);
  for (let i = 0; i < 2; i++) {
    const next = open();
    const operator = next.workspace.bind('O');
    assert.equal(operator.create('main', 'Main', ['O', 'A', 'B']), main);
    assert.equal(operator.send('ask', main, 'Question?'), question);
    assert.throws(() => operator.send('ask', main, 'different'), /reused/);
    assert.throws(() => next.workspace.inspect(notes), /unavailable/);
    assert.throws(() => operator.send('no', pair, 'blocked'), /unavailable/);
    assert.deepEqual(next.workspace.bind('B').open(main).map(row => row.text), ['back']);
    assert.deepEqual(snapshot(next), expected);
    next.close();
  }
});

test('separate handles see committed access changes and deduplicate retries', t => {
  const { open } = temporaryWorkspace(t);
  const first = open();
  const { a, main, question } = seed(first.workspace);
  const second = open();
  const other = second.workspace.bind('A');
  assert.equal(second.workspace.bind('O').send('ask', main, 'Question?'), question);
  assert.equal(other.open(main).length, 1);
  other.leave('leave', main);
  assert.throws(() => a.send('blocked', main, 'stale'), /unavailable/);
  assert.throws(() => first.runs.start('A', main, [question]), /unavailable/);
  first.workspace.bind('O').invite('again', main, 'A');
  assert.throws(() => first.runs.start('A', main, [question]), /Unavailable run input/);
  assert.deepEqual(second.runs.history(), []);
  const id = first.runs.start('B', main, [question]);
  assert.equal(second.runs.history()[0].status, 'running');
  assert.throws(() => second.runs.finish(id, 'abandoned'), /active on another handle/);
  first.close();
  assert.equal(second.runs.history()[0].status, 'needs-review');
});

test('a failed database append rolls back its receipt and all delivery events', t => {
  const { open, path } = temporaryWorkspace(t);
  const { workspace } = open();
  const { o, main } = seed(workspace);
  const before = workspace.history();
  const fault = new DatabaseSync(path);
  try {
    fault.exec(`CREATE TRIGGER fail_write AFTER INSERT ON chat_batches BEGIN SELECT RAISE(FAIL, 'write failed'); END`);
    assert.throws(() => o.send('retry', main, 'once'), /write failed/);
    assert.deepEqual(workspace.history(), before);
    fault.exec('DROP TRIGGER fail_write');
  } finally { fault.close(); }
  o.send('retry', main, 'once');
  assert.equal(workspace.history().length, before.length + 1);
  assert.deepEqual(o.open(main).map(row => row.text), ['Question?', 'once']);
});

test('abrupt exit leaves a run for review; replay never repeats its published response', t => {
  const { open, path } = temporaryWorkspace(t);
  const first = open();
  const { main, question } = seed(first.workspace);
  first.close();
  const module = new URL('../communication/sqlite.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { openWorkspace } from ${JSON.stringify(module)};
    const { workspace, runs } = openWorkspace(process.argv[1], 'O');
    runs.start('A', process.argv[2], [process.argv[3]]);
    workspace.bind('A').send('response', process.argv[2], 'committed');
    process.exit(17);
  `, path, main, question], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 17, child.stderr);
  const recovered = open();
  const [run] = recovered.runs.history();
  assert.deepEqual(run, { id: run.id, actor: 'A', room: main, inputs: [question], status: 'needs-review' });
  const before = snapshot(recovered);
  recovered.close();
  const reopened = open();
  assert.deepEqual(snapshot(reopened), before);
  assert.deepEqual(reopened.workspace.bind('O').open(main).map(row => row.text), ['Question?', 'committed']);
  reopened.runs.finish(run.id, 'abandoned');
  assert.throws(() => reopened.runs.finish(run.id, 'completed'), /UNIQUE/);
  reopened.close();
  const final = open();
  assert.deepEqual(final.runs.history(), [{ ...run, status: 'abandoned' }]);
});
