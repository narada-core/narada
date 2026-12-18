import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSession } from './participant-cache-session.mjs';

function row(turn, { cached = 2048, missing, legacy, ...extra } = {}) {
  const note = JSON.stringify({ actor: 'A', id: 'one', turn: String(turn),
    ...(!legacy && { history: { rows: turn + 10, reason: 'growth' }, phase: 'initial' }),
    cacheCheck: { configuration: 'unchanged', key: 'unchanged', matchingBytes: 8192 }, ...extra });
  return JSON.stringify(missing ? { customType: 'narada:participant-usage-missing', data: { model: 'openai-codex/test', note } }
    : { type: 'usage', kind: 'participant', provider: 'openai-codex', model: 'test', note, usage: { input: 100, cacheRead: cached } });
}
const check = (...lines) => checkSession(lines, 'A', () => {});

test('normal sessions can reuse the cache but temporary sessions do not establish a baseline', async () => {
  const normal = n => row(n, { history: { reason: 'session', rows: 2 } });
  const temporary = row(2, { history: { reason: 'temporary', rows: 3 } });
  assert.equal(await check(...[1, 2, 3, 4].map(normal)), 0);
  assert.equal(await check(normal(1), temporary, ...[3, 4, 5].map(normal)), 2);
});

test('session check requires current diagnostics and three post-reset comparisons', async () => {
  assert.equal(await check(...[1, 2, 3, 4].map(n => row(n, { legacy: true }))), 2);
  const trim = row(2, { history: { reason: 'message limit', rows: 16 } });
  assert.equal(await check(row(1), trim, row(3), row(4)), 2);
  assert.equal(await check(row(1), trim, row(3), row(4), row(5)), 0);
  assert.equal(await check(row(1), ...[2, 3, 4].map(n => row(n, { cached: 0 }))), 1);
});

test('session check never bridges a failed call, retry, continuation, identity change or short prefix', async () => {
  for (const option of [{ missing: true }, { failure: 'connection error' }, { phase: 'retry' }, { phase: 'continuation' },
    { id: 'two' }, { cacheCheck: { key: 'unchanged', configuration: 'unchanged', matchingBytes: 512 } }]) {
    assert.equal(await check(row(1), row(2, option), row(3), row(4)), 2);
  }
  assert.equal(await check(row(1), row(2), row(2), row(3), row(4)), 2);
});

test('20-turn totals count retries and unknowns without exposing prompts', async () => {
  const output = [];
  const rows = Array.from({ length: 21 }, (_, i) => row(i));
  rows.splice(5, 0, row(4, { phase: 'retry' }), row(4, { missing: true }));
  assert.equal(await checkSession(rows, 'A', line => output.push(line)), 0);
  assert.match(output[0], /20\/20 recent turns; 22 calls; 1 unknown; measured uncached 2100, cached 43008/);
});
