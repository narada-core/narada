// Read-only acceptance check. Exit 2 means insufficient evidence, not a pass.
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export async function checkSession(lines, actor = 'A', report = console.log) {
  const sample = new Map(), recent = [];
  let boundary = 'start of records', identity, model, currentFormat;
  for await (const line of lines) {
    if (!line.includes('"participant"') && !line.includes('narada:participant-usage-missing')) continue;
    let entry, note, name;
    try {
      entry = JSON.parse(line);
      if (entry.customType === 'narada:participant-usage-missing' && entry.data.model.startsWith('openai-codex/')) {
        note = JSON.parse(entry.data.note);
        name = entry.data.model.slice('openai-codex/'.length);
      } else {
        if (entry.type !== 'usage' || entry.kind !== 'participant' || entry.provider !== 'openai-codex') continue;
        note = JSON.parse(entry.note);
        name = entry.model;
      }
    } catch { assert.fail('Cannot read a session record. Use a complete Pi session log.'); }
    if (note.actor !== actor) continue;
    const { id, turn, history, phase, cacheCheck: check, failure } = note;
    const usage = entry.usage;
    const modern = history?.reason === 'live' ? 'live'
      : ['session', 'temporary'].includes(history?.reason) ? 'session' : !!history && !!phase;
    if (identity !== id || model !== name || currentFormat !== modern) {
      sample.clear();
      recent.length = 0;
      boundary = 'start of connection or diagnostic format';
      identity = id;
      model = name;
      currentFormat = modern;
    }
    if (usage) for (const key of ['input', 'cacheRead'])
      assert.ok(Number.isSafeInteger(usage[key]) && usage[key] >= 0, `Invalid provider ${key} count`);
    if (!sample.has(turn)) sample.set(turn, []);
    const calls = sample.get(turn);
    const record = { history, phase, check, failure, usage, comparable: false };
    calls.push(record);
    if (sample.size > 20) sample.delete(sample.keys().next().value);

    // A comparison refers to the preceding provider call, not necessarily
    // the previous operator turn. Never bridge a retry, failure or reset.
    const blocked = !id || !turn ? 'missing identity or turn' : failure || !usage ? 'failed or unmeasured request'
      : history?.reason === 'temporary' ? 'temporary session'
      : calls.length !== 1 || (modern && phase !== 'initial') ? 'retry or continuation' : undefined;
    if (blocked) { recent.length = 0; boundary = blocked; continue; }
    // 4096 bytes is a sample filter, not a provider threshold. A reset may
    // start the next sample but cannot count as a comparable follow-up.
    const reset = !check || check.first ? 'no previous comparison'
      : modern && !['growth', 'session'].includes(history.reason) ? history.reason
      : check.key !== 'unchanged' || check.configuration !== 'unchanged' ? 'key or configuration changed'
      : !(check.matchingBytes >= 4096) ? 'short shared prefix' : undefined;
    if (reset) { recent.length = 0; boundary = reset; }
    record.comparable = recent.length > 0;
    recent.push(record);
    if (recent.length > 4) recent.shift();
  }
  const records = [...sample.values()].flat();
  const total = key => records.reduce((n, r) => n + (r.usage?.[key] ?? 0), 0);
  report(`${sample.size}/20 recent turns; ${records.length} calls; ${records.filter(r => !r.usage).length} unknown; measured uncached ${total('input')}, cached ${total('cacheRead')}`);
  if (currentFormat === 'live') {
    report('Live delivery: no history sent. Cache reuse across turns is not required.');
    return 0;
  }
  const eligible = records.filter(r => r.comparable);
  report(`Comparable hits in sample: ${eligible.filter(r => r.usage.cacheRead > 0).length}/${eligible.length}`);
  const followups = recent.slice(1);
  for (const { check, usage } of followups) {
    const items = check.previousItems === undefined ? 'unknown' : `${check.matchingItems}/${check.previousItems}`;
    report(`Matching bytes >= ${check.matchingBytes}; previous items matched ${items}; cached tokens ${usage.cacheRead}/${usage.input + usage.cacheRead}`);
  }
  const misses = followups.filter(r => r.usage.cacheRead === 0);
  report(`${followups.length}/3 consecutive comparisons; ${misses.length} misses; ${misses.filter(r => r.check.previousItems > 0 && r.check.matchingItems === r.check.previousItems).length} with all previous items preserved`);
  if (recent.length < 4 || !currentFormat) {
    report(`INCONCLUSIVE: ${currentFormat || !sample.size ? boundary : 'legacy records without history diagnostics; ' + boundary}`);
    return 2;
  }
  if (misses.length === 3) { report('FAIL: zero cached tokens on all three comparable requests'); return 1; }
  report('PASS: observed reuse. This check does not establish sustained performance.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, actor] = process.argv;
  assert.ok(path, 'Usage: pnpm test:participant-cache SESSION.jsonl [ACTOR]');
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  process.exitCode = await checkSession(lines, actor);
}
