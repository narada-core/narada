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

import { publicationPolicy } from '../communication/publication.ts';
import { include, newRow, participantUsage } from '../extensions/participant-usage.ts';

async function fixture(t, respond, { contextWindow = 128000, tokens = () => 100 } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push(data);
    const answer = respond(data, requests.length);
    if (!answer) return; // Intentionally stalled request for abort tests.
    if (answer instanceof Error) { res.writeHead(400); res.end(JSON.stringify({ error: { message: answer.message } })); return; }
    const tool = typeof answer !== 'string';
    const response = tool ? { role: 'assistant', content: null, tool_calls: [
      { index: 0, id: `call${requests.length}`, type: 'function', function: answer },
    ] } : { role: 'assistant', content: answer };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[response, null], [{}, tool ? 'tool_calls' : 'stop']]) {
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
