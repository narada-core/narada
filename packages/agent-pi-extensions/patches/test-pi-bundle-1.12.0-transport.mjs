// Run with Node 24. Never patch the input installation or import its Codex chunk directly.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';

const patch = join(import.meta.dirname, 'pi-bundle-1.12.0-transport.mjs');
if (process.argv[2] === '--child') {
  await probe(process.argv[3]);
} else {
  if (!process.argv[2]) throw Error('Supply the managed Pi 1.12.0 release directory.');
  const modules = resolve(process.argv[2], 'node_modules');
  const dir = mkdtempSync(join(tmpdir(), 'pi-transport-'));
  const bundle = join(dir, 'bundle');
  const link = join(dir, 'node_modules');
  const file = join(bundle, 'chunks', 'openai-codex-responses-Q5PFL2F6.js');
  const run = (...args) => execFileSync(process.execPath, args, { stdio: 'inherit', timeout: 20000 });
  try {
    cpSync(join(modules, '@earendil-works/pi-coding-agent/dist/bundle'), bundle, { recursive: true });
    symlinkSync(modules, link, 'junction');
    try {
      run(patch, 'restore', bundle);
      const before = readFileSync(file);
      run(import.meta.filename, '--child', 'before', bundle);
      run(patch, 'apply', bundle);
      const after = readFileSync(file);
      run(patch, 'apply', bundle);
      assert.deepEqual(readFileSync(file), after);
      run(import.meta.filename, '--child', 'after', bundle);
      writeFileSync(file, Buffer.concat([after, Buffer.from('// unexpected change')]));
      const changed = readFileSync(file);
      for (const mode of ['apply', 'restore']) {
        const refused = spawnSync(process.execPath, [patch, mode, bundle]);
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr.toString(), /Unrecognized bundle/);
        assert.deepEqual(readFileSync(file), changed);
      }
      writeFileSync(file, after);
      run(patch, 'restore', bundle);
      assert.deepEqual(readFileSync(file), before);
      console.log('PASS: repeat apply, refuse unknown bytes, byte-exact restore');
    } finally { unlinkSync(link); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

async function probe(stage) {
  const bundle = process.argv[4];
  net.Socket.prototype.connect = () => { throw Error('Offline test'); };
  const parts = ['Hello', ' world'];
  const message = { type: 'message', role: 'assistant', id: 'msg_mock' };
  const part = { type: 'output_text', annotations: [], text: parts.join('') };
  const item = { ...message, status: 'completed', content: [part] };
  const frames = [
    { type: 'response.created', response: { id: 'mock', status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { ...part, text: '' } },
    ...parts.map(delta => ({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta })),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'mock', status: 'completed', output: [item] } },
  ];
  let mode, sockets, sends, sse;
  globalThis.fetch = async (_, { signal }) => {
    sse++;
    if (mode.endsWith('-sse')) return new Response(frames.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
    if (mode === 'headers') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    if (mode === 'undici') throw new Error('fetch failed', { cause: Object.assign(new Error('Headers Timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
    return new Response('Gateway Timeout', { status: 504 });
  };
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    constructor() {
      super(); sockets++;
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    close() { this.readyState = 3; }
    send(data) {
      assert.equal(JSON.parse(data).type, 'response.create'); sends++;
      const outgoing = mode === 'mapped' ? frames.slice(0, 1) : mode.endsWith('-ws') ? frames : [];
      outgoing.forEach((event, i) => setTimeout(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify(event),
      })), 5 + i));
    }
  };
  const { VIRTUAL_MODULES } = await import(pathToFileURL(join(bundle, 'chunks/virtual-modules-OMS5BRUU.js')));
  const ai = VIRTUAL_MODULES['@earendil-works/pi-ai'];
  const model = ai.getModel('openai-codex', 'gpt-6.3-astra');
  const provider = ai.getApiProvider(model.api);
  const { createJiti } = createRequire(join(bundle, 'cli.js'))('jiti');
  const loader = createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tryNative: false });
  const ext = resolve(import.meta.dirname, '../extensions');
  const { diagnostics } = await loader.import(join(ext, 'participant-diagnostics.ts'));
  const { compactionFailure } = await loader.import(join(ext, 'participant-compaction.ts'));
  const apiKey = 'x.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'mock' } })).toString('base64url') + '.x';
  const journal = diagnostics(join(bundle, stage + '.sqlite'), () => ({ days: 7, mb: 10 }), () => console.error('Storage failure'));
  const guard = setTimeout(() => { throw Error('Mock stream stalled'); }, 5000);
  try {
    let attempt = 0;
    for (mode of ['chat-ws', 'summary-ws', 'chat-sse', 'summary-sse', 'mapped', 'silent', 'headers', 'undici']) {
      attempt++;
      const chat = mode.startsWith('chat-');
      const success = chat || mode.startsWith('summary-');
      sockets = sends = sse = 0;
      const events = [];
      const direct = mode.endsWith('-sse') || mode === 'headers' || mode === 'undici';
      const stream = await provider.streamSimple({ ...model, baseUrl: 'https://mock.invalid' }, {
        messages: [{ role: 'user', content: 'mock', timestamp: Date.now() }],
      }, {
        apiKey, timeoutMs: 100,
        ...(chat ? { transport: 'auto' } : {
          cacheRetention: 'none',
          [Symbol.for('narada.compaction.transport.v1')]: journal.transport('A', attempt)(),
        }),
        ...(direct ? { transport: 'sse' } : {}),
        onProviderStreamEvent: e => events.push(e.type),
      });
      const deltas = [], terminal = [];
      for await (const event of stream) {
        if (event.type === 'text_delta') deltas.push(event.delta);
        if (event.type === 'done' || event.type === 'error') terminal.push([event.type, event.reason]);
      }
      const result = await stream.result();
      const rows = (await journal.inspect('operation=transport')).split('\n').reverse()
        .filter(r => r.includes(` #${attempt} trace `)).map(r => r.split(' phase=')[1]);
      if (success) {
        const content = result.content.map(block => [block.type, block.text]);
        const outcome = { deltas, content, terminal, stopReason: result.stopReason, sockets, sends, sse };
        const baseline = join(bundle, `${mode}.json`);
        if (stage === 'before') writeFileSync(baseline, JSON.stringify(outcome));
        else assert.deepEqual(outcome, JSON.parse(readFileSync(baseline, 'utf8')));
        assert.deepEqual(deltas, parts);
        assert.deepEqual(content, [['text', 'Hello world']]);
        assert.deepEqual(terminal, [['done', 'stop']]);
        assert.equal(result.stopReason, 'stop');
        assert.deepEqual([sockets, sends, sse], direct ? [0, 0, 1] : [1, 1, 0]);
        const phases = direct ? ['sse_attempt', 'sse_headers', 'sse_done'] : ['ws_attempt', 'ws_mapped', 'ws_done'];
        assert.deepEqual(rows, chat ? [] : ['observer', ...(stage === 'after' ? phases : [])].map(p => `${p} cause=none`));
        console.log(stage, mode, result.stopReason, deltas.join(''), 'SSE calls:', sse, rows);
        continue;
      }
      const category = compactionFailure(new Error('Summarization failed: ' + result.errorMessage));
      console.log(stage, mode, category, 'SSE calls:', sse, rows);
      assert.equal(result.stopReason, 'error');
      assert.equal(category, 'request-timeout');
      assert.deepEqual(events, mode === 'mapped' ? ['response.created'] : []);
      assert.deepEqual([sockets, sends, sse], direct ? [0, 0, 1] : [1, 1, mode === 'mapped' ? 0 : 1]);
      if (mode === 'mapped') assert.equal(result.errorMessage, 'WebSocket idle timeout after 100ms');
      assert.equal(rows[0], 'observer cause=none');
      if (stage === 'before') assert.equal(rows.length, 1);
      else if (mode === 'mapped') {
        assert.deepEqual(rows.map(r => r.split(' parsed=')[0]), ['observer cause=none', 'ws_attempt cause=none', 'ws_mapped cause=none', 'ws_error cause=ws_idle_timeout', 'terminal_error cause=ws_idle_timeout']);
        assert.match(rows[3], /parsed=1 mapped=true lastMessageAgoMs=\d+/);
      } else if (mode === 'silent') {
        assert.match(rows[2], /ws_error cause=ws_idle_timeout parsed=0 mapped=false/);
        assert.equal(rows[3], 'ws_fallback cause=ws_idle_timeout');
        assert.equal(rows.at(-1), 'terminal_error cause=timeout_text');
      } else if (mode === 'headers') {
        assert.ok(rows.some(r => r.startsWith('sse_header_abort ')));
        assert.equal(rows.at(-1), 'terminal_error cause=sse_headers_timeout');
      } else assert.equal(rows.at(-1), 'terminal_error cause=undici_headers_timeout');
    }
  } finally { clearTimeout(guard); await journal.close(); }
}
