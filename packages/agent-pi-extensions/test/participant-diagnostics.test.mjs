import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { compactWithClock, compactionFailure } from '../extensions/participant-compaction.ts';
import { participantProgress } from '../extensions/participant-progress.ts';
import { participantActivity } from '../extensions/participant-activity.ts';
import { diagnostics, filters } from '../extensions/participant-diagnostics.ts';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-diag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const limits = () => ({ days: 30, mb: 1 });
const context = { hasUI: true, ui: { theme: { fg: (_, s) => `!${s}!` }, setWidget() {} } };

test('timer ticks keep the round and activity widgets at the same width', t => {
  let time = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => time);
  const lines = new Map();
  const ctx = { hasUI: true, ui: { theme: { fg: (_, text) => text }, setWidget(key, rows) { lines.set(key, rows?.[0]); } } };
  const progress = participantProgress(ctx, () => true, id => `Astra-${id} [${id}]`);
  const view = participantActivity(ctx, { record() {} }, ['B'], id => id, () => ({ pending: 0 }), () => 'all', () => time);
  t.after(() => { view.close(); progress.close(); });
  const round = progress.begin(false, 9995, false);
  round.progress({ actor: 'C', state: 'completed' });
  round.progress({ actor: 'A', state: 'silent' });
  round.progress({ actor: 'B', state: 'running', queued: [] });
  const job = view.start('B', 'response', 'public response', 600000);
  const widths = new Set();
  for (const [n, clock] of [[9, '00:00:09'], [10, '00:00:10'], [60, '00:01:00'], [99, '00:01:39'], [100, '00:01:40'], [591, '00:09:51'], [3600, '01:00:00']]) {
    time = n * 1000;
    if (n === 3600) job.reset();
    t.mock.timers.tick(1000);
    const summary = lines.get('narada:participant-round'), live = lines.get('narada:participant-activity');
    assert.ok(summary.includes(`running ${clock} · 9995 automatic side rounds available`), summary);
    assert.ok(live.includes(`elapsed ${clock}`), live);
    widths.add([summary, live].map(line => line.split(' ').map(word => word.length).join(',')).join('|'));
  }
  assert.equal(widths.size, 1);
});

test('independent clocks, visibility, operation outcomes and grouped reset causes', () => {
  let time = 0, rows;
  const events = [];
  const view = participantActivity({ hasUI: true, ui: { ...context.ui, setWidget(_, value) { rows = value; } } },
    { record: (...args) => events.push(args) }, ['A', 'B'], a => a, a => ({ pending: 0, percent: a === 'A' ? 0 : undefined }), () => 'activity', () => time);
  const a = view.start('A', 'response', 'public response', 5000);
  time = 2000;
  const b = view.start('B', 'response', 'peer exchange', 1000);
  a.reset(); a.reset(); a.reset('tool');
  time = 3000;
  assert.match(view.status(), /A · response · Blocks automated prompts · elapsed 3s · inactive 1s · left 4s · Pending input IDs: 0 · context 0%/);
  assert.match(view.status(), /B · response · Background · elapsed 1s · inactive 1s · left expired .*context \?/);
  a.end('replied'); b.end('timeout');
  a.reset(); b.end('cancelled');
  assert.deepEqual(events.filter(e => e[3] === 'reset').map(e => [e[6].cause,e[6].count]), [['stream',2],['tool',1]]);
  assert.equal(events.filter(e => e[3] === 'timeout').length, 1);
  assert.equal(rows.length, 1);
  view.start('A', 'compaction', 'participant compaction', 1000).end('failed');
  const retry = view.start('A', 'compaction', 'participant compaction', 1000, 1);
  assert.match(rows[0], /A · !compaction failed! · compaction · Background .*retries 1/);
  retry.end('complete');
  assert.match(view.status(), /response replied · compaction complete · Idle · Pending input IDs: 0/);
  view.close(); assert.equal(rows, undefined);
});

test('idle panels stop measuring, restart for new jobs and retain publication outcomes', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let measures = 0, row;
  const view = participantActivity({ hasUI: true, ui: { ...context.ui, setWidget(_, rows) { row = rows?.[0]; } } },
    { record() {} }, ['C'], a => a, () => { measures++; return { pending: 0 }; }, () => 'all');
  t.after(() => view.close());
  for (const result of ['consumed', 'withdrawn', 'tracking-ended', 'rejected']) {
    const idle = measures;
    t.mock.timers.tick(3000);
    assert.equal(measures, idle);
    const job = view.start('C', 'publication', 'publication', undefined);
    const started = measures;
    t.mock.timers.tick(1000);
    assert.equal(measures, started + 1);
    job.end(result);
    assert.ok(row.includes(`Last publication: ${result}`), row);
    assert.ok(view.status().includes(`Last publication: ${result}`));
  }
});

test('publication shows one clock and input IDs are independent of publication', t => {
  let now = 0, pending = 0, row;
  const view = participantActivity({ hasUI: true, ui: { ...context.ui, setWidget(_, rows) { row = rows?.[0]; } } },
    { record() {} }, ['C'], a => a, () => ({ pending, percent: 18 }), () => 'all', () => now);
  t.after(() => view.close());
  view.start('C', 'response', 'public response', 5000).end('replied');
  const post = view.start('C', 'publication', 'publication', undefined);
  now = 168000;
  view.paint();
  assert.equal(row, 'C · Publication pending · Blocks automated prompts · elapsed 00:02:48 · context 18%');
  assert.doesNotMatch(view.status(), /inactive|left|retries/);
  pending = 2;
  post.end('tracking-ended');
  assert.match(row, /Pending input IDs: 2/);
  assert.doesNotMatch(row, /Idle/);
});

test('diagnostics survive reopening, support all filters and never persist free text', async t => {
  const path = join(temp(t), 'history.sqlite'), plan = randomUUID();
  let log = diagnostics(path, limits, () => {});
  log.record('A', 'response', 1, 'timeout', 'Blocking', { plan, step: 3, text: 'secret-text' });
  log.record('B', 'private', 1, 'complete', 'Background', { plan: 'secret-text', step: 1 });
  log.record('secret-text', 'response', 1, 'failed', 'Blocking');
  assert.match(await log.inspect(''), /private/);
  await log.close();
  log = diagnostics(path, limits, () => {});
  const text = await log.inspect(`actor=A operation=response from=2000-01-01 to=2099-12-31 cycle=${plan} prompt=3 failure=timeout`);
  assert.match(text, /A response #1 timeout Blocking/); assert.doesNotMatch(text, /private/);
  assert.equal(await log.inspect('prompt=4'), 'No matching events.');
  assert.throws(() => filters('from=invalid'));
  await log.close();
  assert.equal(readFileSync(path).includes('secret-text'), false);
});

for (const columns of [13, 14]) test(`${columns}-column history preserves details and supports old inserts and trims`, async t => {
  const path = join(temp(t), 'legacy.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE history (id INTEGER PRIMARY KEY, token TEXT UNIQUE, first INTEGER, last INTEGER,
    actor TEXT, operation TEXT, attempt INTEGER, event TEXT, cause TEXT, count INTEGER, plan TEXT, step INTEGER, readiness TEXT)`);
  db.prepare(`INSERT INTO history VALUES(NULL,'old',?,?,'A','response',1,'failed',NULL,1,NULL,NULL,'Blocking')`).run(Date.now(), Date.now());
  const saved = JSON.stringify({ attemptId: randomUUID() });
  if (columns === 14) {
    db.exec('ALTER TABLE history ADD COLUMN details TEXT');
    db.prepare('UPDATE history SET details=?').run(saved);
  }
  db.close();
  const log = diagnostics(path, limits, () => {});
  const attemptId = randomUUID();
  log.record('A', 'response', 2, 'failed', 'Background', undefined, undefined, undefined,
    { attemptId, stop: 'error', failure: 'request timeout' });
  const rows = (await log.inspect('operation=response failure=failed')).split('\n');
  await log.close();
  assert.equal(rows.length, 2);
  assert.match(rows[0], /failure=request-timeout/);
  assert.ok(rows[0].includes(attemptId));
  assert.ok(rows[1].endsWith(columns === 14 ? `#1 failed Blocking ${saved}` : '#1 failed Blocking'));
  const old = new DatabaseSync(path);
  try {
    old.exec('PRAGMA foreign_keys=OFF');
    const insert = old.prepare('INSERT OR IGNORE INTO history VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?)');
    assert.equal(insert.run('legacy', Date.now(), Date.now(), 'A', 'response', 3, 'started', null, 1, null, null, 'Blocking').changes, 1);
    const details = old.prepare('SELECT details FROM history_details ORDER BY token');
    assert.equal(details.all().length, columns === 14 ? 2 : 1);
    old.exec('DELETE FROM history WHERE id IN (SELECT id FROM history ORDER BY id LIMIT 1)');
    assert.deepEqual(details.all().map(r => JSON.parse(r.details).attemptId), [attemptId]);
    old.exec('DELETE FROM history WHERE id IN (SELECT id FROM history ORDER BY id LIMIT 128)');
    assert.deepEqual(details.all(), []);
  } finally { old.close(); }
});

test('the current worker accepts a legacy batch without a details slot', async t => {
  const worker = new Worker(new URL('../extensions/participant-diagnostics.cjs', import.meta.url), {
    workerData: join(temp(t), 'legacy-batch.sqlite'), execArgv: [],
  });
  const now = Date.now();
  const rows = ['Blocking', 'Background'].map(label =>
    [randomUUID(), now, now, 'A', 'response', 1, 'failed', null, 1, null, null, label]);
  try {
    const reply = once(worker, 'message');
    worker.postMessage({ rows, ...limits(), filter: { operation: 'response' } });
    const [batch] = await reply;
    assert.equal(batch.total, 2);
    assert.deepEqual(batch.results.map(r => [r.token, r.readiness, r.details]),
      [[rows[1][0], 'Background', null], [rows[0][0], 'Blocking', null]]);
  } finally { await worker.terminate(); }
});

test('a rejected detail insert rolls back its history row', async t => {
  const path = join(temp(t), 'atomic.sqlite');
  const log = diagnostics(path, limits, () => {}, 60000);
  await log.inspect('');
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TRIGGER reject_detail BEFORE INSERT ON history_details BEGIN SELECT RAISE(ABORT,'test'); END`);
    log.record('A', 'response', 1, 'failed', 'Background', undefined, undefined, undefined,
      { attemptId: randomUUID(), stop: 'error', failure: 'request timeout' });
    assert.match(await log.inspect(''), /unavailable/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM history').get().n, 0);
    db.exec('DROP TRIGGER reject_detail');
    assert.match(await log.inspect(''), /failure=request-timeout/);
  } finally { db.close(); await log.close(); }
});

test('concurrent writers retain distinct compaction failure categories without error text', async t => {
  const logs = [];
  t.after(() => Promise.all(logs.map(log => log.close())));
  const path = join(temp(t), 'shared.sqlite');
  logs.push(...['A', 'C'].map(() => diagnostics(path, limits, () => {})));
  const errors = ['Summarization failed: generation hit the token cap and the summary is incomplete', 'Summarization failed: ECONNRESET'];
  const categories = ['output-limit', 'connection'];
  await Promise.all(logs.map(async (log, i) => {
    const actor = ['A', 'C'][i];
    const view = participantActivity(context, log, [actor], a => a, () => ({ pending: 0 }), () => 'all');
    const op = view.start(actor, 'compaction', 'participant compaction', 1000, i);
    let category;
    const result = await compactWithClock(new AbortController().signal, 1, async () => { throw Error(errors[i] + ' private-key-123'); }, c => { category = c; });
    assert.equal(result, 'compaction failed');
    op.end('failed', category); view.close();
    assert.match(await log.inspect(`failure=${categories[i]}`), new RegExp(`${actor} compaction #${i + 1} failed Background failure=${categories[i]}$`));
  }));
  assert.equal((await logs[0].inspect('failure=failed')).split('\n').length, 2);
  assert.equal(readFileSync(path).includes('private-key-123'), false);
  assert.equal(compactionFailure(Error('private-key-123')), 'unknown');
  assert.equal(compactionFailure(Error('Summarization failed: 429')), 'rate-limit');
  assert.equal(compactionFailure(Error('Summarization failed: request timeout')), 'request-timeout');
});

test('storage failure warns once, bounds the queue and retries without a new event', async t => {
  const dir = join(temp(t), 'missing'); let warnings = 0;
  const log = diagnostics(join(dir, 'history.sqlite'), limits, () => warnings++, 60);
  for (let n = 0; n < 1100; n++) log.record('A', 'response', 1, 'complete', 'Blocking');
  assert.match(await log.inspect(''), /unavailable/);
  assert.match(log.summary(), /1024 pending, 76 dropped/);
  mkdirSync(dir);
  for (let n = 0; n < 100 && !log.summary().includes('1024 saved'); n++) await delay(50);
  assert.equal(warnings, 1); assert.match(log.summary(), /1024 saved, 0 pending/);
  await log.close();
});

test('retention deletes old records and enforces a reduced file limit including side files', async t => {
  const dir = temp(t), path = join(dir, 'bounded.sqlite');
  let mb = 2;
  const log = diagnostics(path, () => ({ days: 1, mb }), () => {});
  const plan = randomUUID();
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < 1000; j++) log.record('A', 'response', 1, 'complete', 'Blocking', { plan, step: i * 1000 + j + 1 });
    assert.match(await log.inspect(''), /complete/);
  }
  assert.ok(statSync(path).size > 1000000);
  mb = 1;
  assert.match(await log.inspect('prompt=12000'), /complete/);
  assert.equal(await log.inspect('prompt=1'), 'No matching events.');
  assert.ok(readdirSync(dir).reduce((n, f) => n + statSync(join(dir,f)).size, 0) <= 1000000);
  await log.close();
  const db = new DatabaseSync(path);
  db.exec('UPDATE history SET first=1, last=1'); db.close();
  const reopened = diagnostics(path, limits, () => {});
  assert.equal(await reopened.inspect(''), 'No matching events.');
  await reopened.close();
});
