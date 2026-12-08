// Opt-in probe: node --import tsx test/pi-queue-probe.mjs <Pi 1.7 dist/index.js> [--actual]
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DispatchOwner, WorkQueue } from '../extensions/queue-core.ts';

const dir = await mkdtemp(join(tmpdir(), 'pi-queue-probe-'));
process.env.PI_CODING_AGENT_DIR = dir;
const m = await import(pathToFileURL(resolve(process.argv[2])).href);
const requests = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const content = JSON.parse(body).messages.at(-1).content;
  requests.push(typeof content === 'string' ? content : content.map(block => block.text).join(''));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'Probe complete' }, null], [{}, 'stop']]) {
    const chunk = { id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe', choices: [{ index: 0, delta, finish_reason }] };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe', choices: [], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 } })}\n\n`);
  res.end('data: [DONE]\n\n');
});
let runtime;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  globalThis.queueProbe = { url: `http://127.0.0.1:${server.address().port}/v1`, complete: null, expected: null, editor: null };
  const probe = globalThis.queueProbe;
  const extensionMode = process.argv.includes('--extension');
  const actual = extensionMode || process.argv.includes('--actual');
  let queueOwnsTurns = actual;
  probe.Editor = class extends m.CustomEditor {
    addToHistory() {}
    remember(text) { super.addToHistory(text); }
  };
  await mkdir(join(dir, 'extensions'));
  if (extensionMode) {
    for (const name of ['work-queue.ts', 'queue-core.ts']) {
      await copyFile(new URL(`../extensions/${name}`, import.meta.url), join(dir, 'extensions', name));
    }
  }
  if (actual) {
    await copyFile(new URL('../extensions/repeat-turns.ts', import.meta.url), join(dir, 'extensions', 'repeat-turns.ts'));
    // Load real Ledger code via the installed dependency tree; suppress only its automatic dispatch hook.
    const { default: registerLedger } = await import('../extensions/on-context-threshold.ts');
    const path = join(dir, 'context-threshold.json');
    await writeFile(path, JSON.stringify({ version: 2, triggers: { ledger: { enabled: true, mode: 'once', percent: 0.01, prompt: 'ledger follow-up' } } }));
    probe.registerLedger = pi => registerLedger(pi, path, () => !queueOwnsTurns);
  }
  await writeFile(join(dir, 'extensions', 'probe.ts'), `export default function(pi) {
    const p = globalThis.queueProbe;
    p.registerLedger?.(pi);
    pi.events.on('narada:repeat-result', data => p.repeatDone?.(data));
    pi.registerProvider('probe', {baseUrl:p.url, apiKey:'local', api:'openai-completions', models:[{
      id:'probe',name:'Probe',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:256
    }]});
    pi.on('session_start', (_, ctx) => {
      ctx.ui.setEditorComponent((...args) => p.editor = new p.Editor(...args));
      p.setDraft = text => ctx.ui.setEditorText(text);
      p.send = (expected) => {
        if (expected.repeat) pi.sendMessage({customType:'probe-repeat',content:expected.text,display:true,details:{token:expected.token}}, {triggerTurn:true});
        else pi.sendUserMessage(expected.text);
      };
      p.remember = text => {pi.appendEntry('probe-original',{text}); p.editor.remember(text);};
    });
    pi.on('input', e => {
      if(e.source==='extension' && e.text==='blocked by input hook') return {action:'handled'};
    });
    pi.on('before_agent_start', e => {
      const a=p.expected;
      if (!a || (a.repeat ? e.messageType!=='custom'||e.message.details?.token!==a.token : e.messageType!=='user'||e.prompt!==a.text)) return;
      a.started=true;
      a.confirm();
    });
    pi.on('agent_before_settle', e => {if(p.expected?.started) p.expected.outcome=e.outcome;});
    pi.on('agent_settled', e => {if(p.expected?.started) p.complete?.(e.aborted?'aborted':p.expected.outcome);});
  }`);
  runtime = await m.createAgentSessionRuntime(async options => {
    const services = await m.createAgentSessionServices(options);
    return { ...await m.createAgentSessionFromServices({ ...options, services, noTools: true }), services, diagnostics: [] };
  }, { cwd: dir, agentDir: dir, sessionManager: m.SessionManager.inMemory(dir) });
  let key;
  const terminal = new Proxy({ columns: 100, rows: 30, kittyProtocolActive: false, start(input) { key = input; } }, { get: (o, k) => o[k] ?? (() => {}) });
  await new m.InteractiveMode(runtime, { terminal }).init();
  await runtime.session.setModel(runtime.services.modelRuntime.getModel('probe', 'probe'));

  if (extensionMode) {
    for (const text of ['plain first', '/repeat 2 final  text', 'plain last', 'blocked by input hook', 'must remain pending']) {
      probe.setDraft(text);
      key('\x1b[113;7u');
    }
    await new Promise(resolve => setTimeout(resolve, 5800));
    assert.equal(requests.length, 4);
    assert.equal(requests[0], 'plain first');
    assert.match(requests[1], /^final  text\n+Iteration 1 of 2/);
    assert.match(requests[2], /^final  text\n+Iteration 2 of 2/);
    assert.equal(requests[3], 'plain last');
    console.log('PASS: work queue shortcut ran real Repeat automatically and kept the following item pending on uncertainty');
  } else {
  async function turn(text, repeat, confirm) {
    const expected = { text, repeat, confirm, token: crypto.randomUUID(), started: false };
    probe.expected = expected;
    let timer;
    try {
      return await new Promise(resolve => {
        timer = setTimeout(() => resolve('unconfirmed'), 1500);
        // The probe profile has no other automatic senders. Do not send inside a settle hook.
        probe.complete = outcome => setImmediate(() => resolve(outcome ?? 'unconfirmed'));
        probe.send(expected);
      });
    } finally {
      clearTimeout(timer);
      probe.expected = probe.complete = null;
    }
  }
  const queue = new WorkQueue(text => text.startsWith('/repeat ') ? 'repeat' : 'prompt', {
    owner: new DispatchOwner(),
    async dispatch(item, attempt) {
      const repeat = item.kind === 'repeat';
      if (actual && repeat) {
        let confirmed = false;
        let timer;
        const done = new Promise(resolve => {
          timer = setTimeout(() => resolve({ status: 'unconfirmed', reason: 'Repeat did not report completion' }), 3000);
          probe.expected = { text: `${item.text.slice('/repeat 2 '.length)}\n\nIteration 1 of 2.`, repeat: false, confirm: () => {} };
        });
        const unsubscribe = runtime.session.subscribe(e => {
          if (e.type === 'message_start' && e.message.role === 'user') {
            const text = typeof e.message.content === 'string' ? e.message.content : e.message.content.map(block => block.text ?? '').join('');
            if (!confirmed && text.startsWith(probe.expected.text)) {
              confirmed = attempt.confirmStart();
              if (confirmed) probe.remember(item.text);
            }
          }
        });
        let finish;
        const completed = new Promise(resolve => { finish = resolve; });
        probe.repeatDone = result => {
          if (!confirmed || result.prompt !== item.text.slice('/repeat 2 '.length)) return;
          setImmediate(() => finish(result.status === 'replaced' ? { ...result, status: 'aborted' } : result));
        };
        try {
          await runtime.session.prompt(item.text);
          return await Promise.race([done, completed]);
        } finally { clearTimeout(timer); unsubscribe(); probe.repeatDone = probe.expected = null; }
      }
      const texts = repeat ? [1, 2].map(i => `${item.text.slice('/repeat 2 '.length)}\nIteration ${i} of 2`) : [item.text];
      let confirmed = false;
      for (const text of texts) {
        const outcome = await turn(text, repeat, () => {
          if (!confirmed) {
            confirmed = attempt.confirmStart();
            if (confirmed && repeat) probe.remember(item.text);
          }
        });
        if (outcome !== 'completed') return { status: outcome === 'error' ? 'failed' : outcome, reason: 'Probe turn did not complete' };
      }
      return { status: 'finished' };
    },
  });
  queue.add('plain first');
  const edit = queue.beginEdit();
  const original = queue.add('/repeat 2 old text');
  assert.equal(queue.edit(original, '/repeat 2 final  text'), true);
  edit();
  queue.add('plain last');
  queue.add('blocked by input hook');
  queue.add('must remain pending');
  const results = [];
  while (queue.canDispatch) {
    results.push((await queue.runNext()).status);
    if (actual && results.length === 2) {
      assert.deepEqual(requests.map(text => text.split('\n')[0]), ['plain first', 'final  text', 'final  text']);
      // Treat Ledger as work admitted by the owner between queue items, not a competing sender.
      await runtime.session.prompt('/on-context-threshold check');
      await runtime.session.waitForIdle();
      assert.equal(requests.at(-1), 'ledger follow-up');
    }
  }
  assert.deepEqual(results, ['finished', 'finished', 'finished', 'unconfirmed']);
  assert.equal(requests.length, actual ? 5 : 4);
  assert.equal(requests[0], 'plain first');
  assert.match(requests[1], /^final  text\n+Iteration 1 of 2/);
  assert.match(requests[2], /^final  text\n+Iteration 2 of 2/);
  assert.equal(requests.at(-1), 'plain last');
  if (actual) {
    assert.equal(runtime.session.sessionManager.getBranch().filter(e => e.customType === 'probe-original').length, 1);
    assert.equal(requests[3], 'ledger follow-up');
    assert.equal(queue.items[1].text, 'must remain pending');
    console.log('PASS: explicit Repeat result, automatic Ledger handoff before the next prompt, and no progression after an unconfirmed prompt');
  }
  assert.equal(queue.items[1].text, 'must remain pending');
  key('\x1b[A');
  assert.equal(probe.editor.getText(), '/repeat 2 final  text');
  key('\x1b[A');
  assert.equal(probe.editor.getText(), '/repeat 2 final  text');
  console.log('PASS: automatic FIFO, edited repeat ran twice, Up-arrow recalled the original command, and an intercepted prompt paused the queue');
  }
} finally {
  await runtime?.dispose();
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
// InteractiveMode installs process-level handlers; this is a standalone test process.
process.exitCode = 0;
