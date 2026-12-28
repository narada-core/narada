import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import register from '../extensions/auto-response.ts';
import { createAgentSession, DefaultResourceLoader, SessionManager } from '@earendil-works/pi-coding-agent';

const error = { role: 'assistant', provider: 'openai-codex', stopReason: 'error', errorMessage: 'Codex error: Request blocked.' };
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'narada-response-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = {};
  const load = () => register({ on: (name, fn) => handlers[name] = fn,
    registerCommand: (name, cmd) => handlers[name] = cmd.handler }, dir);
  load();
  const toggle = (select = (_, rows) => rows[0]) => handlers['auto-response']('', { ui: { select, notify() {} } });
  return { dir, handlers, toggle, load };
}

test('auto-response switch persists; exact Codex errors only', async t => {
  const { handlers, toggle, load } = setup(t);
  const prompt = { role: 'user', content: [{ type: 'text', text: '/literal' }] };
  const run = (last = error, extra = {}) => handlers.agent_before_settle({ outcome: 'error',
    context: { pendingMessages: [], contextMessages: [prompt, last] }, ...extra });
  await toggle(() => undefined);
  assert.equal(run(), undefined);
  await toggle();
  load();
  for (const change of [{ provider: 'other' }, { errorMessage: error.errorMessage + ' more' }, { stopReason: 'aborted' }])
    assert.equal(run({ ...error, ...change }), undefined);
  assert.equal(run(error, { continue: true }), undefined);
  assert.equal(run(error, { outcome: 'completed' }), undefined);
  assert.equal(run().entries[0].content[0].text, '/literal\n\nError: Codex error: Request blocked.\nWTF');
  assert.equal(prompt.content[0].text, '/literal');
  for (let retry = 2; retry <= 99; retry++) assert.equal(run().continue, true);
  assert.equal(run(), undefined);
  handlers.agent_settled();
  assert.equal(run().continue, true);
  await toggle();
  load();
  assert.equal(run(), undefined);
});

test('Pi stops after 99 retries in the same run', async t => {
  const { dir, toggle } = setup(t);
  await toggle();
  const local = { api: 'openai-completions', apiKey: 'fake', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'test' }] };
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { local } }));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: 'test', retry: { enabled: false } }));
  const options = { agentDir: dir, cwd: dir };
  const resourceLoader = new DefaultResourceLoader({ ...options, noExtensions: true, extensionFactories: [pi => register(pi, dir)] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ ...options, resourceLoader, sessionManager: SessionManager.inMemory(dir), noTools: 'all' });
  t.after(() => session.dispose());
  const requests = [];
  session.agent.streamFunction = (_model, context) => {
    requests.push(context.messages.at(-1));
    const message = { ...error, content: [], model: 'test', api: local.api, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } };
    if (requests.length > 100) message.errorMessage = 'unexpected retry';
    return { async *[Symbol.asyncIterator]() { yield { type: 'error', reason: 'error', error: message }; }, result: async () => message };
  };
  await session.sendUserMessage('first\nsecond');
  assert.equal(requests.length, 100);
  assert.equal(requests[0].content[0].text, 'first\nsecond');
  for (const m of requests.slice(1)) {
    assert.equal(m.role, 'user');
    assert.equal(m.content[0].text, 'first\nsecond\n\nError: Codex error: Request blocked.\nWTF');
  }
});
