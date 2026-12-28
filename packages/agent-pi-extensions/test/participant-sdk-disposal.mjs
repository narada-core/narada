// Run with the path to the isolated Pi build's dist/index.js. No external provider.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

assert.ok(process.argv[2], 'Supply the path to the patched dist/index.js');
const root = await mkdtemp(join(tmpdir(), 'pi-dispose-'));
process.env.PI_CODING_AGENT_DIR = root;
test.after(() => rm(root, { recursive: true, force: true }));
const { createAgentSession, SessionManager } = await import(pathToFileURL(process.argv[2]));

for (const mode of ['preflight', 'active', 'steer', 'followUp', 'abort first']) {
  test(`SDK disposal: ${mode}`, { timeout: 15000 }, async t => {
    const received = Promise.withResolvers(), release = Promise.withResolvers();
    const bodies = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      bodies.push(JSON.parse(body));
      received.resolve();
      await release.promise;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const response = { id: 'local', model: 'test', object: 'chat.completion.chunk', created: 1,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } };
      res.end(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`);
    });
    t.after(() => { release.resolve(); server.close(); server.closeAllConnections(); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const local = { api: 'openai-completions', apiKey: 'fake', baseUrl, models: [{ id: 'test' }] };
    await writeFile(join(root, 'models.json'), JSON.stringify({ providers: { local } }));
    await writeFile(join(root, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: 'test' }));
    const { session } = await createAgentSession({ cwd: root, agentDir: root,
      sessionManager: SessionManager.inMemory(root), noTools: 'all' });
    t.after(() => session.dispose());
    assert.equal(session.model?.baseUrl, baseUrl);
    let first, queued;
    const run = session.sendUserMessage('initial-990', { onSubmission(_, result) { first = result; } });
    if (mode === 'preflight') {
      session.dispose();
      release.resolve();
      await assert.rejects(run, /disposed/);
      assert.equal(await first, 'replaced');
      assert.equal(bodies.length, 0);
      return;
    }
    await received.promise;
    assert.equal(await first, 'consumed');
    if (mode !== 'active') {
      await session.sendUserMessage('withdrawn-991', { deliverAs: mode === 'steer' ? 'steer' : 'followUp',
        onSubmission(_, result) { queued = result; } });
    }
    if (mode === 'steer' || mode === 'followUp') {
      let withdraw, duplicate;
      await session.sendUserMessage('withdrawn-991', { deliverAs: mode,
        onSubmission(_, result, cancel) { duplicate = result; withdraw = cancel; } });
      assert.equal(session.pendingMessageCount, 2);
      withdraw();
      withdraw();
      assert.equal(await duplicate, 'withdrawn');
      assert.equal(session.pendingMessageCount, 1);
      assert.equal(session.agent.peekQueuedMessages().length, 1);
    }
    if (mode === 'abort first') await session.abort();
    session.dispose();
    release.resolve();
    await run;
    assert.equal(bodies.length, 1, 'do not retry the initial HTTP request');
    assert.match(JSON.stringify(bodies[0]), /initial-990/);
    assert.doesNotMatch(JSON.stringify(bodies), /withdrawn-991|submissionReceipt/);
    if (mode !== 'active') assert.equal(await queued, 'replaced');
    assert.equal(session.pendingMessageCount, 0);
    await assert.rejects(session.sendUserMessage('after disposal'), /disposed/);
  });
}
