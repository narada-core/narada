import type { CompactionFailure } from './participant-compaction.js';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

export type PromptRef = { plan: string; step: number };
export type OperationName = 'response' | 'compaction' | 'private' | 'delivery' | 'exchange' | 'publication';
export type Outcome = 'local-queue' | 'started' | 'replied' | 'silent' | 'failed' | 'timeout' | 'cancelled' | 'complete' | 'blocked' | 'held' | 'discarded' | 'deferred' | 'paused' | 'resumed' | 'reset';
export type Cause = 'stream' | 'tool' | 'result';
export type Label = 'Blocking' | 'Background';
type Row = [string, number, number, string, OperationName, number, Outcome, Cause | CompactionFailure | null, number, string | null, number | null, Label];
type Filter = Record<string, string | number>;
export function filters(args: string) {
  const result: Filter = {};
  for (const pair of args.trim().split(/\s+/).filter(Boolean)) {
    const match = /^(actor|operation|from|to|cycle|prompt|failure)=([\w.:-]+)$/.exec(pair);
    if (!match) throw Error('Use actor=A operation=response from=2026-01-01 to=2026-01-31T23:59:59Z cycle=PLAN-ID prompt=1 failure=timeout');
    const [, key, value] = match;
    if (key === 'from' || key === 'to') {
      if (!Number.isFinite(Date.parse(value))) throw Error('Use an ISO date or time.');
      result[key] = Date.parse(value);
    } else if (key === 'prompt') {
      if (!/^[1-9]\d*$/.test(value)) throw Error('Use a positive prompt number.');
      result[key] = Number(value);
    } else result[key] = key === 'actor' ? value.toUpperCase() : value;
  }
  return result;
}

export function diagnostics(path: string | undefined, limits: () => { days: number; mb: number }, warn: () => void, retryMs = 5000) {
  const buffer: Row[] = [];
  let worker: Worker | undefined, timer: NodeJS.Timeout | undefined, failed = false, busy = false, closing = false;
  let total: number | undefined, dropped = 0, inflight: Row[] = [];
  let query: { filter: Filter; remaining: number; done(text: string): void } | undefined;
  let finish: (() => void) | undefined;
  function stop() {
    clearTimeout(timer);
    query?.done('Diagnostic storage unavailable.'); query = undefined;
    const child = worker; worker = undefined;
    if (child) { child.removeAllListeners(); void child.terminate().then(finish, finish); }
    else finish?.();
  }
  function schedule(delay: number) {
    if (!path || busy || timer) return;
    timer = setTimeout(flush, delay); timer.unref();
  }
  function unavailable() {
    if (worker) { worker.removeAllListeners(); void worker.terminate(); worker = undefined; }
    busy = false;
    buffer.unshift(...inflight); inflight = [];
    if (buffer.length > 1024) dropped += buffer.splice(0, buffer.length - 1024).length;
    query?.done('Diagnostic storage unavailable.'); query = undefined;
    if (!failed && !closing) { try { warn(); } catch {} }
    failed = true;
    if (closing) stop(); else schedule(retryMs);
  }
  function flush() {
    clearTimeout(timer); timer = undefined;
    if (busy || !path) return;
    try {
      if (!worker) {
        worker = new Worker(new URL('./participant-diagnostics.cjs', import.meta.url), { workerData: path, execArgv: [] });
        worker.on('error', unavailable);
        worker.once('exit', unavailable);
        worker.on('message', ({ failed: error, total: count, results }) => {
          if (error) return unavailable();
          busy = failed = false; inflight = []; total = count;
          if (results) {
            query?.done(results.map((r: Record<string, string | number>) => `${new Date(r.first).toISOString()} ${r.actor} ${r.operation} #${r.attempt} ${r.event} ${r.readiness}` +
              (r.event === 'failed' && r.cause ? ` failure=${r.cause}` : r.cause ? ` ${r.cause} ×${r.count} until ${new Date(r.last).toISOString()}` : '') + (r.plan ? ` cycle=${r.plan} prompt=${r.step}` : '')).join('\n') || 'No matching events.');
            query = undefined;
          }
          if (!query) worker?.unref();
          if (buffer.length || query) schedule(0);
          else if (closing) stop();
          else schedule(3600000);
        });
        worker.unref();
      }
      if (query) worker.ref();
      busy = true;
      inflight = buffer.splice(0, 128);
      if (query) query.remaining -= inflight.length;
      worker.postMessage({ rows: inflight, ...limits(), filter: query && query.remaining <= 0 ? query.filter : undefined });
    } catch { unavailable(); }
  }
  // Read the saved count and apply retention even when a reopened session is idle.
  schedule(100);
  return {
    record(actor: string, operation: OperationName, attempt: number, event: Outcome, label: Label, ref?: PromptRef, reset?: { cause: Cause; count: number; first: number; last: number }, category?: CompactionFailure) {
      if (closing || !path || !/^(?:[A-J]|-)$/.test(actor)) return;
      const now = Date.now();
      const valid = ref && /^[a-f0-9-]{36}$/i.test(ref.plan) && Number.isSafeInteger(ref.step);
      if (buffer.length === 1024) { buffer.shift(); dropped++; }
      buffer.push([randomUUID(), reset?.first ?? now, reset?.last ?? now, actor, operation, attempt, event, reset?.cause ?? category ?? null,
        reset?.count ?? 1, valid ? ref.plan : null, valid ? ref.step : null, label]);
      if (!failed && !busy && buffer.length === 1) { clearTimeout(timer); timer = undefined; schedule(100); }
    },
    summary: () => !path ? 'Diagnostics: no persistent session.' : `Diagnostics: ${total ?? '?'} saved, ${buffer.length + inflight.length} pending, ${dropped} dropped${failed ? ', storage unavailable' : ''}.`,
    inspect(args: string) {
      const filter = filters(args);
      if (!path || closing) return Promise.resolve('No persistent session.');
      if (query) return Promise.resolve('Another diagnostic query is running.');
      return new Promise<string>(done => { query = { filter, remaining: buffer.length, done }; worker?.ref(); flush(); });
    },
    close() {
      closing = true;
      if (!path || (!worker && !buffer.length && !busy && !query)) { stop(); return; }
      if (!buffer.length && !busy && !query) return new Promise<void>(done => { finish = done; stop(); });
      return new Promise<void>(done => { const deadline = setTimeout(stop, 1000); finish = () => { clearTimeout(deadline); done(); }; flush(); });
    },
  };
}
export type Diagnostics = ReturnType<typeof diagnostics>;
