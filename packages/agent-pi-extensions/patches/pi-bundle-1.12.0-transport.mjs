// Managed Pi 1.12.0 uses a separate, minified Codex implementation. Never edit a different build.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [action, root] = process.argv.slice(2);
if (!root || !['check', 'apply', 'restore'].includes(action) || process.argv.length !== 4)
  throw Error('Usage: node pi-bundle-1.12.0-transport.mjs check|apply|restore PATH_TO_DIST_BUNDLE');
const file = join(root, 'chunks', 'openai-codex-responses-Q5PFL2F6.js');
const original = '6e54988b8964e83698e4fa32a95eed1e4156574c90dae2e77ad9aa13af4533d9';
const hash = text => createHash('sha256').update(text).digest('hex');

// Only fixed labels and numeric counters can leave the adapter. Keep raw errors local.
const helpers = `const transportTrace = Symbol.for('narada.compaction.transport.v1');
const timerSources = new WeakMap();
function timerError(source, message) {
  const error = new Error(message);
  timerSources.set(error, source);
  return error;
}
function transportCause(error) {
  for (let e = error, depth = 0; e && depth < 8; depth++, e = e.cause) {
    const timer = timerSources.get(e);
    if (timer) return timer;
    if (e.code === 'UND_ERR_HEADERS_TIMEOUT') return 'undici_headers_timeout';
    if (e.code === 'UND_ERR_BODY_TIMEOUT') return 'undici_body_timeout';
    if (e.code === 'UND_ERR_CONNECT_TIMEOUT') return 'undici_connect_timeout';
    if (e.code === 'ETIMEDOUT') return 'socket_timeout';
    if (e instanceof CodexApiError) return /timed? ?out|timeout/i.test(e.message) ? 'api_timeout_text' : 'api_error';
  }
  return /timed? ?out|timeout/i.test(error?.message ?? '') ? 'timeout_text' : 'other';
}
`;
const observer = `const trace = (phase, error, received, mapped) => {
  try {
    const snapshot = received && {
      parsed: received.count, mapped,
      lastMessageAgoMs: received.last === undefined ? null : Math.floor(performance.now() - received.last),
    };
    options?.[transportTrace]?.(phase, error === undefined ? 'none' : transportCause(error), snapshot);
  } catch { /* Diagnostics must not affect transport decisions. */ }
};`;

// Use short unique anchors rather than storing a copy of the entire minified module.
const entry = 'var stream=(model,context,options)=>{';
const edits = [
  [entry, helpers + entry + observer],
  ['...buildBaseOptions(model,context,options,apiKey),', '...buildBaseOptions(model,context,options,apiKey),[transportTrace]:options?.[transportTrace],'],
  ['websocketStarted=!1;try{', 'websocketStarted=!1;const received=options?.[transportTrace]?{count:0}:undefined;trace("ws_attempt");try{'],
  ['websocketStarted=!0,startEmitted', 'websocketStarted=!0,trace("ws_mapped"),startEmitted'],
  ['grammarToolInputProperties,options),options?.signal?.aborted)throw new Error("Request was aborted");assertSuccessfulOutput(output),stream2.push({type:"done",reason:output.stopReason,message:output}),stream2.end();return',
   'grammarToolInputProperties,options,received),options?.signal?.aborted)throw new Error("Request was aborted");assertSuccessfulOutput(output),trace("ws_done"),stream2.push({type:"done",reason:output.stopReason,message:output}),stream2.end();return'],
  ['catch(error){let aborted=options?.signal?.aborted', 'catch(error){trace("ws_error",error,received,websocketStarted);let aborted=options?.signal?.aborted'],
  ...['retriedMissingWebSocketContinuation', 'retriedWebSocketConnectionLimit'].map(key => [`${key}=!0;continue`, `trace("ws_retry",error);${key}=!0;continue`]),
  ['throw error;recordWebSocketSseFallback', 'throw error;trace("ws_fallback",error);recordWebSocketSseFallback'],
  ['try{let headerTimeoutSignal=', 'try{trace("sse_attempt");let headerTimeoutSignal='],
  ['?new Error(`Codex SSE response headers timed out after ${httpTimeoutMs}ms`):error', '?(trace("sse_header_abort",error),timerError("sse_headers_timeout",`Codex SSE response headers timed out after ${httpTimeoutMs}ms`)):error'],
  ['combinedSignal.cleanup()}if(await options?.onResponse', 'combinedSignal.cleanup()}trace("sse_headers");if(await options?.onResponse'],
  ['isRetryableError(response.status,errorText)){', 'isRetryableError(response.status,errorText)){trace("sse_status_retry");'],
  ['info.friendlyMessage||info.message)}catch(error){', 'info.friendlyMessage||info.message)}catch(error){trace("sse_error",error);'],
  ['!lastError.message.includes("usage limit")){', '!lastError.message.includes("usage limit")){trace("sse_retry",error);'],
  ['assertSuccessfulOutput(output),stream2.push({type:"done",reason:output.stopReason,message:output}),stream2.end()}catch(error){output.stopReason=',
   'assertSuccessfulOutput(output),trace("sse_done"),stream2.push({type:"done",reason:output.stopReason,message:output}),stream2.end()}catch(error){trace(options?.signal?.aborted?"aborted":"terminal_error",error);output.stopReason='],
  ['new Error(`WebSocket connect timeout after', 'timerError("ws_connect_timeout",`WebSocket connect timeout after'],
  ['new Error(`WebSocket idle timeout after', 'timerError("ws_idle_timeout",`WebSocket idle timeout after'],
  ['parseWebSocket(socket,signal,idleTimeoutMs){', 'parseWebSocket(socket,signal,idleTimeoutMs,received){'],
  ['queue.push(parsed),wake()', 'queue.push(parsed),received&&(received.last=performance.now(),received.count++),wake()'],
  ['grammarToolInputProperties,options){let{socket,entry,reused,release}', 'grammarToolInputProperties,options,received){let{socket,entry,reused,release}'],
  ['parseWebSocket(socket,options?.signal,idleTimeoutMs)', 'parseWebSocket(socket,options?.signal,idleTimeoutMs,received)'],
];
function transform(text, reverse) {
  for (const pair of reverse ? [...edits].reverse() : edits) {
    const [from, to] = reverse ? [pair[1], pair[0]] : pair;
    const index = text.indexOf(from);
    if (index < 0 || index !== text.lastIndexOf(from)) throw Error(`Unexpected bundle at anchor ${pair[0].slice(0, 45)}. No changes.`);
    text = text.slice(0, index) + to + text.slice(index + from.length);
  }
  return text;
}
const bytes = readFileSync(file);
const source = bytes.toString();
if (!bytes.equals(Buffer.from(source))) throw Error('Invalid bundle encoding.');
const installed = hash(source) !== original;
const plain = installed ? transform(source, true) : source;
const patched = transform(plain, false);
if (hash(plain) !== original || transform(patched, true) !== plain || (installed && source !== patched))
  throw Error('Unrecognized bundle. No changes.');
const target = action === 'check' ? source : action === 'apply' ? patched : plain;
if (source !== target) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, target, { flag: 'wx', mode: statSync(file).mode });
    if (!readFileSync(file).equals(bytes)) throw Error('Bundle changed during verification.');
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}
console.log(`${target === plain ? 'original' : 'instrumented'} ${hash(target)} ${file}`);
