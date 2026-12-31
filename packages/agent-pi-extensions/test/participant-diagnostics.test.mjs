import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { compactWithClock, compactionFailure } from '../extensions/participant-compaction.ts';
import { participantActivity } from '../extensions/participant-activity.ts';
import { diagnostics, filters } from '../extensions/participant-diagnostics.ts';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-diag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const limits = () => ({ days: 30, mb: 1 });
const context = { hasUI: true, ui: { theme: { fg: (_, s) => `!${s}!` }, setWidget() {} } };

test('independent clocks, visibility, operation outcomes and grouped reset causes', () => {
  let time = 0, rows;
  const events = [];
  const view = participantActivity({ hasUI: true, ui: { ...context.ui, setWidget(_, value) { rows = value; } } },
    { record: (...args) => events.push(args) }, ['A', 'B'], a => a, a => ({ pending: 0, percent: a === 'A' ? 0 : undefined }), () => false, () => time);
  const a = view.start('A', 'response', 'public response', 5000);
  time = 2000;
  const b = view.start('B', 'response', 'peer exchange', 1000);
  a.reset(); a.reset(); a.reset('tool');
  time = 3000;
  assert.match(view.status(), /A · response · Blocking · elapsed 3s · inactive 1s · left 4s · retries 0 · 0 pending · context 0%/);
  assert.match(view.status(), /B · response · Background · elapsed 1s · inactive 1s · left expired .*context \?/);
  a.end('replied'); b.end('timeout');
  a.reset(); b.end('cancelled');
  assert.deepEqual(events.filter(e => e[3] === 'reset').map(e => [e[6].cause,e[6].count]), [['stream',2],['tool',1]]);
  assert.equal(events.filter(e => e[3] === 'timeout').length, 1);
  assert.equal(rows.length, 1);
  view.start('A', 'compaction', 'participant compaction', 1000).end('failed');
  const retry = view.start('A', 'compaction', 'participant compaction', 1000, 1);
  assert.match(rows[0], /response replied · !compaction failed! · compaction · Background .*retries 1/);
  retry.end('complete');
  assert.match(view.status(), /response replied · compaction complete · Idle · elapsed —/);
  view.close(); assert.equal(rows, undefined);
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

test('concurrent writers retain distinct compaction failure categories without error text', async t => {
  const logs = [];
  t.after(() => Promise.all(logs.map(log => log.close())));
  const path = join(temp(t), 'shared.sqlite');
  logs.push(...['A', 'C'].map(() => diagnostics(path, limits, () => {})));
  const errors = ['Summarization failed: generation hit the token cap and the summary is incomplete', 'Summarization failed: ECONNRESET'];
  const categories = ['output-limit', 'connection'];
  await Promise.all(logs.map(async (log, i) => {
    const actor = ['A', 'C'][i];
    const view = participantActivity(context, log, [actor], a => a, () => ({ pending: 0 }), () => true);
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
