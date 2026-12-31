import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { probe, sessions } from './participant-session-probe.mjs';
import { participantSessions } from '../extensions/participant-sessions.ts';
import { participantFiles } from '../extensions/participant-files.ts';
import { effective } from '../extensions/participant-settings.ts';

import { publicationPolicy } from '../communication/publication.ts';
import { include, newRow, participantUsage } from '../extensions/participant-usage.ts';

async function fixture(t, respond, { contextWindow = 128000, tokens = () => 100, capped = false } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push(data);
    const answer = await respond(data, requests.length);
    if (!answer) return; // Intentionally stalled request for abort tests.
    if (answer instanceof Error) { res.writeHead(400); res.end(JSON.stringify({ error: { message: answer.message } })); return; }
    const tool = typeof answer !== 'string';
    const response = tool ? { role: 'assistant', content: null, tool_calls: [
      { index: 0, id: `call${requests.length}`, type: 'function', function: answer },
    ] } : { role: 'assistant', content: answer };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[response, null], [{}, capped ? 'length' : tool ? 'tool_calls' : 'stop']]) {
      const count = tokens(requests.length);
      const usage = finish_reason ? { prompt_tokens: count, completion_tokens: 10, total_tokens: count + 10, prompt_tokens_details: { cached_tokens: 40 } } : undefined;
      res.write(`data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model: 'probe', choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const root = await mkdtemp(join(tmpdir(), 'pi-test-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modelsPath = join(root, 'models.json');
  const local = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local', models: [{ id: 'probe', contextWindow }] };
  await writeFile(modelsPath, JSON.stringify({ providers: { local } }));
  const runtime = await ModelRuntime.create({ modelsPath, authPath: join(root, 'auth.json') });
  const model = runtime.getModel('local', 'probe');
  return { runtime, model, requests };
}

test('only accepted partial posts retain the public input, never the raw proposal', async t => {
  const { runtime, model, requests } = await fixture(t, () => 'fragment-819', { capped: true });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const send = content => driver.run({ actor: 'A', model, channel: 'public', routing: true,
    systemPrompt: 'test', content, tools: [], options: {}, meter: { options: {}, record() {} },
    check() {}, allowed: () => false, accept: () => content !== 'reject-513' });
  assert.equal((await send('retain-932')).stopReason, 'length');
  await send('reject-513');
  await send('follow up');
  const history = JSON.stringify(requests.at(-1).messages);
  assert.match(history, /retain-932/);
  assert.doesNotMatch(history, /fragment-819|reject-513/);
});

for (const channel of ['public', 'private']) test(`Pi compacts ${channel} history with native settings and separate accounting`, async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => n === 4 ? 'summary-407' : `answer-${n}`,
    { contextWindow: 60000, tokens: n => n === 3 ? 59900 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const rows = [];
  const usage = participantUsage({ appendUsage: row => rows.push(row) }, () => true, () => assert.fail('meter'));
  const source = { id: 'a', actor: 'A', capacity: 60000 };
  const send = content => driver.run({ actor: 'A', model, channel, content, systemPrompt: 'test',
    options: { maxTokens: 150 }, tools: [], check() {}, allowed: () => false,
    meter: channel === 'private' ? usage.privateCall(source) : usage.publicTurn().call(source, { reason: 'session', rows: 1 }, false) });
  for (let n = 1; n <= 3; n++) await send(`turn-${n} ` + 'a '.repeat(20000));
  assert.equal(requests.length, 4, 'summary must run before the next prompt');
  assert.notEqual(requests[3].max_tokens ?? requests[3].max_completion_tokens, 150);
  assert.match(JSON.stringify(requests[3].messages), /turn-1/);
  await send('follow-up');
  assert.equal(requests.length, 5);
  assert.match(JSON.stringify(requests[4].messages), /summary-407/);
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /turn-1/);
  if (channel === 'private') {
    assert.equal(rows.length, 0);
    assert.equal([...usage.privateRows.values()][0].counts.output, 50);
  } else {
    assert.deepEqual(rows.map(r => JSON.parse(r.note).phase), ['initial', 'initial', 'initial', 'compaction', 'initial']);
    assert.equal(rows[3].usage.output, 10);
    assert.doesNotMatch(JSON.stringify(rows), /summary-407|turn-1/);
  }
});

for (const automatic of [false, true]) test(`routed public fact survives rollback and ${automatic ? 'automatic' : 'manual'} compaction`, async t => {
  const fact = 'orchid-491';
  const { runtime, model, requests } = await fixture(t, (data, n) => {
    if (n === 2) return 'private-reply-918';
    if (n === 3) return new Error('failed request');
    const remembered = JSON.stringify(data.messages).includes(fact);
    if (n === 6) return remembered ? `Retained fact: ${fact}` : 'Fact missing';
    if (n === 7) return remembered ? fact : 'Unknown';
    return `unapproved-draft-${n}`;
  }, { contextWindow: 60000, tokens: n => automatic && n === 5 ? 59900 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const outputs = [], summaries = [];
  const meter = { options: {}, record(_, reply) { outputs.push(reply.usage.output); },
    compaction(_, usage) { summaries.push(usage.output); } };
  const send = (content, channel = 'public') => driver.run({ actor: 'A', model, channel, content,
    systemPrompt: 'test', routing: channel === 'public', options: {}, tools: [], check() {}, allowed: () => false, meter });
  const pad = 'a '.repeat(20000);
  await send(`Remember ${fact}. ${pad}`);
  await send('private-question-917', 'private');
  assert.equal((await send('discard-this-input')).stopReason, 'error');
  await send(`next ${pad}`);
  await send(`last ${pad}`);
  if (!automatic) assert.equal(await driver.compact('A', 'public', meter, AbortSignal.timeout(5000), 90), 'compacted');
  assert.equal(requests.length, 6);
  assert.ok(!JSON.stringify(requests[5].messages).includes('unapproved-draft'), 'proposal in summary request');
  const reply = await send('What was the fact?');
  assert.equal(requests.length, 7);
  for (const i of [3, 4, 5, 6]) {
    const body = JSON.stringify(requests[i].messages);
    assert.ok(!/private-|unapproved-draft|discard-this-input/.test(body), `restricted text in request ${i + 1}`);
    assert.equal(body.split(fact).length - 1, 1, `fact count in request ${i + 1}`);
  }
  assert.ok(JSON.stringify(requests[6].messages).includes('Retained fact:'), 'next request must use the summary');
  assert.equal(reply.content[0].text, fact);
  assert.deepEqual(summaries, [10]);
  assert.deepEqual(outputs.filter(Boolean), [10, 10, 10, 10, 10]);
});

for (const automatic of [false, true]) test(`verified public input survives an incomplete ${automatic ? 'automatic' : 'manual'} summary`, async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => n === 4 ? 'Summary without the identifiers.' : 'proposal-934',
    { contextWindow: 60000, tokens: n => automatic && n === 3 ? 59900 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const send = (content, facts = []) => driver.run({ actor: 'A', model, channel: 'public', routing: true, content,
    recall: { facts, tooLarge: () => assert.fail('small facts must fit') }, systemPrompt: 'test', options: {},
    tools: [], check() {}, allowed: () => false, meter: { options: {}, record() {} } });
  const pad = 'a '.repeat(20000);
  const facts = [{ author: 'B', text: 'orchid-512' }, { author: 'O', text: 'violet-201' }];
  await send(`orchid-512 violet-201 unverified-123 ${pad}`, facts);
  await send(`padding ${pad}`);
  await send(`recent-987 ${pad}`, [{ author: 'O', text: 'recent-987' }]);
  if (!automatic) assert.equal(await driver.compact('A', 'public', { options: {} }, AbortSignal.timeout(5000), 90), 'compacted');
  await send('first check');
  await send('second check');
  assert.equal(requests.length, 6);
  for (const request of requests.slice(4)) {
    const body = JSON.stringify(request.messages);
    assert.match(body, /Summary without the identifiers/);
    for (const fact of ['orchid-512', 'violet-201', 'recent-987']) assert.equal(body.split(fact).length - 1, 1, fact);
    assert.doesNotMatch(body, /proposal-934|unverified-123/);
    const row = request.messages.find(m => JSON.stringify(m).includes('orchid-512'));
    assert.deepEqual(JSON.parse(row.content).earlierPublicAuthors, ['B', 'O']);
  }
  driver.reset('A', 'public');
  await send('after revocation');
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /orchid-512|violet-201|recent-987/);
});

test('oversized public recall reports the limit and keeps the generated summary', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => n === 4 ? 'short-summary' : 'proposal',
    { contextWindow: 60000, tokens: n => n === 3 ? 59900 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  let warnings = 0;
  const send = (content, facts = []) => driver.run({ actor: 'A', model, channel: 'public', routing: true, content,
    recall: { facts, tooLarge() { warnings++; } }, systemPrompt: 'test', options: {}, tools: [], check() {},
    allowed: () => false, meter: { options: {}, record() {} } });
  const pad = 'a '.repeat(20000);
  const text = `large-input-718 ${pad}`;
  await send(text, [{ author: 'O', text }]);
  await send(pad);
  await send(pad);
  await send('next');
  assert.equal(warnings, 1);
  assert.match(JSON.stringify(requests[4]), /short-summary/);
  assert.doesNotMatch(JSON.stringify(requests[4]), /large-input-718/);
});

test('manual compaction keeps histories and summary usage separate', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => `result-${n}`);
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const counts = [];
  const meter = channel => ({ options: {}, record() {}, compaction(_, usage) { counts.push([channel, usage.output]); } });
  const send = (channel, content) => driver.run({ actor: 'A', model, channel, content, systemPrompt: 'test',
    options: {}, tools: [], check() {}, allowed: () => false, meter: meter(channel) });
  for (const channel of ['public', 'private']) {
    const compact = () => driver.compact('A', channel, meter(channel), AbortSignal.timeout(5000), 90);
    assert.equal(await compact(), 'no history');
    for (let i = 0; i < 3; i++) await send(channel, `${channel}-turn-${i} ` + 'a '.repeat(20000));
    assert.equal(await driver.compact('A', channel, meter(channel), AbortSignal.timeout(5000), 90, 20), 'below minimum');
    assert.equal(await compact(), 'compacted');
    assert.equal(await compact(), 'already compacted');
    await send(channel, 'follow up');
    assert.match(JSON.stringify(requests.at(-1).messages), new RegExp(`result-${requests.length - 1}`));
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /turn-0/);
  }
  assert.deepEqual(counts, [['public', 10], ['private', 10]]);
  assert.doesNotMatch(JSON.stringify(requests.slice(5)), /public-turn|result-4/);
});

test('native threshold changes on an existing session and triggers at the selected percentage', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => `answer-${n}`,
    { contextWindow: 60000, tokens: n => n === 2 ? 44989 : n === 3 ? 44990 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const send = threshold => driver.run({ actor: 'A', model, channel: 'public', content: 'a '.repeat(20000),
    systemPrompt: 'test', threshold, options: {}, tools: [], check() {}, allowed: () => false, meter: { options: {}, record() {} } });
  await send();
  await send();
  assert.equal(requests.length, 2);
  await send(75);
  assert.equal(requests.length, 4);
});

test('three simultaneous public summaries: two provider failures and one success', { timeout: 15000 }, async t => {
  const actors = ['A', 'B', 'C'];
  const allStarted = Promise.withResolvers(), release = Promise.withResolvers();
  const summaries = [], completed = [], accepted = [], recorded = [];
  const { runtime, model, requests } = await fixture(t, async (body, n) => {
    if (n <= 9) return `answer-${n}`;
    const actor = /history-([ABC])/.exec(JSON.stringify(body.messages))?.[1];
    summaries.push(actor);
    if (summaries.length === 3) allStarted.resolve();
    await release.promise;
    return actor === 'C' ? 'summary-C' : new Error('simulated summary failure');
  }, { contextWindow: 60000, tokens: n => n >= 7 && n <= 9 ? 59900 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => { release.resolve(); driver.close(); });
  const send = actor => driver.run({ actor, model, channel: 'public', routing: true,
    content: `history-${actor} ` + 'a '.repeat(20000), systemPrompt: 'test', options: {}, tools: [],
    check() {}, allowed: () => false, accept() { accepted.push(actor); return true; },
    meter: { options: {}, record() { recorded.push(actor); }, compaction() { completed.push(actor); } } });
  for (let i = 0; i < 2; i++) await Promise.all(actors.map(send));
  accepted.length = recorded.length = 0;
  const pending = Promise.allSettled(actors.map(send));
  await Promise.race([allStarted.promise, pending.then(() => assert.fail('expected three concurrent summaries'))]);
  assert.deepEqual(summaries.sort(), actors);
  assert.deepEqual(recorded.sort(), actors);
  t.diagnostic(`Accepted before summary release: ${accepted.length}`);
  release.resolve();
  const outcomes = await pending;
  assert.deepEqual(outcomes.map(r => r.status), ['fulfilled', 'fulfilled', 'fulfilled']);
  assert.deepEqual(completed, ['C']);
  assert.deepEqual(accepted.sort(), actors);
  assert.equal(requests.length, 12);
});

for (const overflow of [true, false]) test(`held public summary: ${overflow ? 'restart after overflow' : 'final response before threshold summary'}`, { timeout: 15000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const events = [];
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (overflow && n === 3) return new Error("This model's maximum context length is 60000 tokens. However, your messages resulted in 65000 tokens.");
    if (n === 4) {
      events.push('summary');
      started.resolve();
      return release.promise;
    }
    return `answer-${n}`;
  }, { contextWindow: 60000, tokens: n => !overflow && n === 3 ? 59900 : 100 });
  const open = () => participantSessions(tmpdir(), async () => runtime);
  const driver = open();
  t.after(() => { release.resolve('cleanup'); driver.close(); });
  const phases = [], advances = [];
  const send = (owner, content) => owner.run({ actor: 'A', model, channel: 'public', routing: true,
    deferCompaction: overflow ? undefined : () => { events.push('deferred'); },
    startActivity(phase) { phases.push(phase); return () => advances.push(phase); },
    content, systemPrompt: 'test', options: {}, tools: [], check() {}, allowed: () => false,
    meter: { options: {}, record(_, reply) { events.push(reply.stopReason); } },
    accept() { events.push('accepted'); return true; } });
  for (let i = 0; i < 2; i++) await send(driver, `prior-${i} ` + 'a '.repeat(20000));
  events.length = phases.length = advances.length = 0;
  const pending = send(driver, 'owned-step ' + 'b '.repeat(20000));
  if (!overflow) {
    const reply = await Promise.race([pending, started.promise.then(() => assert.fail('summary before routing'))]);
    assert.equal(reply.content[0].text, 'answer-3');
    assert.deepEqual(events, ['stop', 'accepted', 'deferred']);
    assert.deepEqual(phases, ['response']);
    assert.ok(advances.filter(p => p === 'response').length >= 2, 'output delta and final message');
    const summary = driver.compact('A', 'public', {}, new AbortController().signal, 35, undefined, () => advances.push('compaction'));
    await started.promise;
    release.resolve('threshold-summary');
    assert.equal(await summary, 'compacted');
    assert.ok(advances.includes('compaction'), 'summary output refreshes the compaction timer');
    assert.equal(events.filter(e => e === 'accepted').length, 1);
    assert.equal(requests.length, 4);
    return;
  }
  await Promise.race([started.promise, pending.then(() => assert.fail('no summary'))]);
  assert.deepEqual(phases, ['response', 'compaction']);
  assert.equal(events.includes('accepted'), false);
  driver.close();
  release.resolve('obsolete-summary');
  await assert.rejects(pending);
  assert.equal(requests.length, 4, 'closed session must not retry');
  const fresh = open();
  t.after(() => fresh.close());
  await send(fresh, 'owned-step');
  assert.equal(requests.length, 5);
  const history = JSON.stringify(requests[4].messages);
  assert.doesNotMatch(history, /prior-|obsolete-summary/);
  assert.equal(history.split('owned-step').length, 2);
});

test('an interrupted detached summary releases the session for one new attempt', { timeout: 10000 }, async t => {
  const held = Promise.withResolvers();
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (n === 4) { held.resolve(); return; }
    return n === 5 ? 'replacement summary' : `answer-${n}`;
  }, { contextWindow: 60000, tokens: n => n === 3 ? 59900 : 100 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const send = content => driver.run({ actor: 'A', model, channel: 'public', routing: true, deferCompaction() {},
    content, systemPrompt: 'test', options: {}, tools: [], check() {}, allowed: () => false,
    meter: { options: {}, record() {} }, accept: () => true });
  for (let i = 0; i < 3; i++) await send(`input-${i} ` + 'a '.repeat(20000));
  const controller = new AbortController();
  const summary = driver.compact('A', 'public', {}, controller.signal, 35, undefined, () => {});
  await held.promise;
  controller.abort();
  assert.notEqual(await summary, 'compacted');
  assert.equal(await driver.compact('A', 'public', {}, AbortSignal.timeout(5000), 35), 'compacted');
  await send('after recovery');
  assert.equal(requests.length, 6);
  assert.match(JSON.stringify(requests[5].messages), /replacement summary/);
});

test('router owns overflow: Pi must not summarize or retry the interrupted input', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => n === 3
    ? new Error("This model's maximum context length is 60000 tokens. However, your messages resulted in 65000 tokens.")
    : `answer-${n}`, { contextWindow: 60000 });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const deferred = [];
  const send = content => driver.run({ actor: 'A', model, channel: 'public', routing: true,
    deferCompaction: reason => deferred.push(reason), content, systemPrompt: 'test', options: {}, tools: [],
    check() {}, allowed: () => false, meter: { options: {}, record() {} }, accept: () => true });
  for (let i = 0; i < 2; i++) await send(`prior-${i} ` + 'a '.repeat(30000));
  assert.equal((await send('interrupted')).stopReason, 'error');
  assert.deepEqual(deferred, ['overflow']);
  assert.equal(requests.length, 3);
  assert.equal(await driver.compact('A', 'public', {}, new AbortController().signal, 35), 'compacted');
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /interrupted/);
  await send('interrupted and new');
  assert.equal(requests.length, 5);
  assert.equal(JSON.stringify(requests[4].messages).split('interrupted').length, 2);
});

test('only a successful overflow compaction can retry a failed provider attempt', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (n === 3) return new Error("This model's maximum context length is 60000 tokens. However, your messages resulted in 65000 tokens.");
    return n === 4 ? 'overflow-summary' : `answer-${n}`;
  }, { contextWindow: 60000 });
  await sessions(runtime, model, async send => {
    for (let i = 0; i < 2; i++) await send({ question: `prior-${i} ` + 'a '.repeat(20000) });
    const answer = await send({ question: 'retry-once ' + 'b '.repeat(20000) });
    assert.equal(answer, 'answer-5');
    assert.equal(requests.length, 5);
    assert.match(JSON.stringify(requests[4].messages), /overflow-summary/);
    assert.match(JSON.stringify(requests[4].messages), /retry-once/);
  });
});

test('public reset leaves a running private request and its history intact', async t => {
  let driver;
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (n === 3) driver.reset('A', 'public');
    return `reply-${n}`;
  });
  await sessions(runtime, model, async (send, instance) => {
    driver = instance;
    await send({ messages: [{ author: 'P', text: 'public-before' }] });
    await send({ question: 'private-before' });
    await send({ question: 'private-during' });
    await send({ question: 'private-after' });
    await send({ messages: [{ author: 'O', text: 'public-after' }] });
    const dm = JSON.stringify(requests[3]);
    assert.match(dm, /private-before/);
    assert.match(dm, /reply-3/);
    assert.doesNotMatch(dm, /public-before/);
    assert.doesNotMatch(JSON.stringify(requests[4]), /public-before|private-|reply-/);
  });
});

test('revocation during a pending request cannot restore either prior history', async t => {
  const started = Promise.withResolvers();
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (n === 3) { started.resolve(); return; }
    return `reply-${n}`;
  });
  await sessions(runtime, model, async (send, driver) => {
    await send({ question: 'private-before' });
    await send({ messages: [{ author: 'O', text: 'public-before' }] });
    const pending = send({ question: 'pending-before' });
    await started.promise;
    driver.reset('A');
    await assert.rejects(pending);
    await send({ question: 'private-after' });
    await send({ messages: [{ author: 'O', text: 'public-after' }] });
    assert.doesNotMatch(JSON.stringify(requests.slice(3)), /-before|reply-[12]/);
  });
});

test('Pi restores only completed turns after cancellation, provider error, rejected format and configuration changes', async t => {
  const started = Promise.withResolvers();
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (n === 2) { started.resolve(); return; }
    if (n === 3) return new Error('bad request');
    return `reply-${n}`;
  });
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  const send = (content, signal = new AbortController().signal, systemPrompt = 'initial') => driver.run({
    actor: 'A', model, channel: 'public', systemPrompt, content, options: { signal },
    meter: { options: {}, record() {} }, tools: [], allowed: () => false, check: () => signal.throwIfAborted(),
    accept: () => content !== 'invalid-format',
  });
  await send('remember-me');
  const controller = new AbortController();
  const pending = send('cancel-this', controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal((await send('provider-failure')).stopReason, 'error');
  await send('invalid-format');
  await send('continue', undefined, 'updated');
  assert.equal(requests.length, 5);
  const final = JSON.stringify(requests.at(-1).messages);
  assert.match(final, /updated/);
  assert.match(final, /remember-me/);
  assert.match(final, /reply-1/);
  assert.doesNotMatch(final, /cancel-this|provider-failure|invalid-format|reply-4/);
});

test('Pi participant keeps local context only until disposal and exposes no tools', async t => {
  const { runtime, model, requests } = await fixture(t, (data, n) => {
    const code = JSON.stringify(data.messages).match(/test code: ([a-f0-9]{8})/)?.[1];
    return n > 2 && code ? code : 'OK';
  });
  const rows = await probe(runtime, model);
  assert.deepEqual(rows.map(r => r.recall), [null, null, true, true]);
  await sessions(runtime, model, send => send({ messages: [{ author: 'O', text: 'fresh' }] }));
  assert.deepEqual(requests.map(r => r.messages.filter(m => m.role === 'user').length), [1, 2, 3, 4, 1]);
  assert.ok(requests.every(r => !r.tools?.length));
  assert.doesNotMatch(JSON.stringify(requests[4]), /test code|item-649/);
});

// Test-only router. A model reply never goes directly to Main.
async function deliver(send, policy, signal, usage, text, tools = []) {
  const reply = await send({ messages: [{ author: 'O', text }], tools }, signal, message => {
    include(usage, message.usage);
    if (['error', 'aborted'].includes(message.stopReason)) usage.incomplete = true;
  });
  signal.throwIfAborted();
  return reply ? policy.propose({ actor: 'A', text: reply }) : 'silent';
}

test('authorized evidence and previews persist until reset, but private replies stay isolated', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => `reply-${n}`);
  await sessions(runtime, model, async (send, driver) => {
    const ask = request => send(request, new AbortController().signal, () => {});
    const row = text => ({ messages: [{ author: 'O', text }] });
    await ask(row('remember-me'));
    await ask({ ...row('inspect'), evidence: 'temporary-731' });
    await ask({ messages: [{ author: 'T', text: 'preview-732' }] });
    await ask({ question: 'private-733' });
    await ask(row('continue'));
    await ask({ actor: 'B', question: 'other-participant' });
    await ask({ question: 'follow-up' });
    driver.reset('A');
    await ask(row('after revocation'));
    await ask({ question: 'new private thread' });
  });
  const inputs = requests.map(r => JSON.stringify(r.messages));
  assert.match(inputs[1], /temporary-731/);
  assert.match(inputs[2], /preview-732/);
  assert.match(inputs[3], /private-733/);
  assert.doesNotMatch(inputs[3], /remember-me|reply-|temporary-731|preview-732/);
  assert.match(inputs[4], /remember-me/);
  assert.match(inputs[4], /reply-1/);
  assert.match(inputs[4], /temporary-731/);
  assert.match(inputs[4], /preview-732/);
  assert.doesNotMatch(inputs[4], /private-733|reply-4/);
  assert.doesNotMatch(inputs[5], /private-733|reply-/);
  assert.match(inputs[6], /private-733/);
  assert.match(inputs[6], /reply-4/);
  assert.doesNotMatch(inputs[6], /other-participant|remember-me|reply-[12356]|temporary-731|preview-732/);
  for (const input of inputs.slice(7)) assert.doesNotMatch(input, /remember-me|reply-|temporary-731|preview-732|private-733|follow-up/);
});

test('routed read evidence survives a turn but not removal of the read capability', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) => n === 1
    ? { name: 'read', arguments: '{}' } : `rejected-proposal-${n}`);
  const driver = participantSessions(tmpdir(), async () => runtime);
  t.after(() => driver.close());
  let reads = 0;
  const read = { name: 'read', label: 'Read', description: 'Synthetic evidence',
    parameters: { type: 'object', properties: {} }, async execute() {
      reads++;
      return { content: [{ type: 'text', text: 'file-marker-451' }], details: {} };
    } };
  const send = (content, tools) => driver.run({ actor: 'A', model, channel: 'public', routing: true,
    systemPrompt: 'test', content, tools, options: {}, meter: { options: {}, record() {} },
    check() {}, allowed: () => !reads });
  await send('inspect', [read]);
  await send('follow up', [read]);
  await send('access removed', []);
  assert.equal(reads, 1);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.map(r => r.messages.filter(m => m.role === 'tool' && m.content === 'file-marker-451').length), [0, 1, 1, 0]);
  assert.doesNotMatch(JSON.stringify(requests), /rejected-proposal/);
  assert.doesNotMatch(JSON.stringify(requests[3]), /inspect|file-marker|follow up/);
});

for (const saved of [false, true]) test(`file revocation clears both HTTP histories before regrant: ${saved ? 'saved' : 'new'} grant`, { timeout: 15000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-regrant-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'public.txt'), 'public-file-473');
  await writeFile(join(cwd, 'private.txt'), 'private-file-474');
  const continuation = Promise.withResolvers();
  const { runtime, model, requests } = await fixture(t, (request, n) => {
    if (n === 10) { continuation.resolve(request); return; } // Hold the file result at the provider.
    if ([1, 3, 9].includes(n)) return { name: 'read', arguments: JSON.stringify({ path: n === 3 ? 'private.txt' : 'public.txt' }) };
    if (n === 2) return 'discarded-draft-475';
    if (n === 4) return 'private-reply-476';
    return 'OK';
  });
  const driver = participantSessions(cwd, async () => runtime);
  t.after(() => driver.close());
  const pi = { getActiveTools: () => ['read'], getAllTools: () => [{ name: 'read', sourceInfo: { source: 'builtin' } }] };
  const files = participantFiles(pi, { cwd }, () => true, driver, saved ? ['A'] : []);
  const grant = confirm => files.grant('A', 'A', { confirm: async () => confirm });
  if (!saved) assert.equal(await grant(true), true);
  const send = (channel, content) => files.request('A', model, 'test', [], content,
    new AbortController().signal, true, { options: {}, record() {} }, effective({ evidence: 'off' }), channel, () => true);
  const proposal = await send('public', 'public-question-477');
  assert.equal(proposal.content[0].text, 'discarded-draft-475');
  // Do not publish the returned proposal. Inspect the subsequent HTTP bodies.
  await send('private', 'private-question-478');
  await send('public', 'public follow-up');
  await send('private', 'private follow-up');
  const bodies = requests.map(r => JSON.stringify(r));
  assert.equal(bodies.length, 6);
  assert.match(bodies[1], /public-file-473/);
  assert.match(bodies[3], /private-file-474/);
  assert.match(bodies[4], /public-file-473/);
  assert.match(bodies[5], /private-file-474/);
  assert.match(bodies[5], /private-reply-476/);
  assert.doesNotMatch(bodies.join(''), /discarded-draft-475/);
  assert.doesNotMatch(bodies[4], /private-/);
  assert.doesNotMatch([bodies[2], bodies[3], bodies[5]].join(''), /public-file-473|public-question-477/);

  files.revoke('A');
  assert.equal(await grant(false), false);
  assert.equal(files.enabled('A'), false);
  // Regrant before either channel runs. A change to the tool list must not
  // mask a failure to reset the old sessions at revocation.
  assert.equal(await grant(true), true);
  await send('public', 'fresh public');
  await send('private', 'fresh private');
  assert.equal(requests.length, 8);
  for (const request of requests.slice(6)) {
    assert.deepEqual(request.tools.map(t => t.function.name), ['read']);
    assert.doesNotMatch(JSON.stringify(request), /file-47[34]|draft-475|reply-476|question-47[78]|follow-up/);
  }

  // Revoke while the provider has the read result. The old request's failure
  // cleanup must not restore a checkpoint over the replacement history.
  const pending = send('public', 'interrupted-479');
  const received = await Promise.race([continuation.promise, pending.then(() => assert.fail('missing read continuation'))]);
  assert.match(JSON.stringify(received), /public-file-473/);
  const ended = assert.rejects(pending, /aborted|ended/i);
  files.revoke('A');
  assert.equal(await grant(true), true);
  await send('public', 'replacement-480');
  await ended;
  await send('public', 'verify replacement');
  assert.equal(requests.length, 12);
  assert.doesNotMatch(JSON.stringify(requests.slice(10)), /file-473|interrupted-479|fresh public/);
  assert.match(JSON.stringify(requests[11]), /replacement-480/);
});

test('Pi restores the read budget and uses only the current turn binding', async t => {
  const { runtime, model, requests } = await fixture(t, (_, n) =>
    [2, 5].includes(n) ? { name: 'read', arguments: '{}' } : 'OK');
  const executed = [];
  await sessions(runtime, model, async send => {
    for (const text of ['permission only', 'first read', 'peer', 'second read']) {
      let remaining = text !== 'peer';
      const read = { name: 'read', label: 'Read', description: 'Synthetic read',
        parameters: { type: 'object', properties: {} }, async execute() {
          executed.push(text);
          remaining = false;
          return { content: [{ type: 'text', text: `result: ${text}` }], details: {} };
        } };
      await send({ messages: [{ author: text === 'peer' ? 'B' : 'O', text }], tools: [read], allowed: () => remaining });
    }
  });
  assert.deepEqual(executed, ['first read', 'second read']);
  assert.deepEqual(requests.map(r => r.tools?.length ?? 0), [1, 1, 0, 0, 1, 0]);
  assert.match(JSON.stringify(requests[5].messages), /permission only/);
  assert.deepEqual(requests[5].messages.filter(m => m.role === 'tool').map(m => m.content),
    ['result: first read', 'result: second read']);
});

test('Pi restricts tools, counts continuations and keeps publication under router control', { timeout: 15000 }, async t => {
  const policy = publicationPolicy(['A']);
  policy.set('A', 'approve');
  const { runtime, model, requests } = await fixture(t, (_, n) => {
    if (n === 1) return { name: 'shared_results', arguments: '{}' };
    if (n === 2) return 'draft only';
    if (n === 3) return { name: 'bash', arguments: '{"command":"echo forbidden-output"}' };
    policy.set('A', 'deny'); // change while the provider is responding
    return 'blocked';
  });
  let reads = 0;
  const sample = { name: 'shared_results', label: 'Sample', description: 'Return one synthetic test value.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      reads++;
      return { content: [{ type: 'text', text: 'temporary-value-731' }], details: {} };
    },
  };
  const usage = newRow('A');
  const { signal } = new AbortController();
  await sessions(runtime, model, async send => {
    assert.equal(await deliver(send, policy, signal, usage, 'inspect', [sample]), 'approve');
    assert.equal(reads, 1);
    assert.deepEqual(usage.counts, { input: 120, output: 20, cacheRead: 80, cacheWrite: 0 });
    assert.equal(usage.incomplete, false);
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['shared_results']);
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /temporary-value-731/);
    const draft = policy.pending('A');
    assert.equal(draft.text, 'draft only');
    assert.equal(policy.take(draft).text, 'draft only');
    assert.throws(() => policy.take(draft));
    await assert.rejects(deliver(send, policy, signal, usage, 'unauthorized', [sample]));
    assert.equal(reads, 1);
    assert.equal(policy.count('A'), 0);
    assert.equal(await deliver(send, policy, signal, usage, 'after revocation'), 'deny');
    assert.equal(policy.count('A'), 0);
    assert.equal(requests[3].tools?.length ?? 0, 0);
    assert.doesNotMatch(JSON.stringify(requests[3].messages), /temporary-value-731|draft only|inspect/);
  });
});

test('cancellation stops a pending Pi response and cannot create a draft', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const { runtime, model } = await fixture(t, () => { started.resolve(); });
  const policy = publicationPolicy(['A']);
  policy.set('A', 'approve');
  const controller = new AbortController();
  const usage = newRow('A');
  await sessions(runtime, model, async send => {
    const pending = deliver(send, policy, controller.signal, usage, 'cancel this');
    await started.promise;
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(policy.count('A'), 0);
    assert.equal(usage.incomplete, true);
  });
});
