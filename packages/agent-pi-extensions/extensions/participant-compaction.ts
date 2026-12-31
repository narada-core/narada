import { providerFailure } from './participant-usage.js';

// Never export the exception, its message, or any provider-supplied code.
export function compactionFailure(error: unknown) {
  if (!(error instanceof Error)) return 'unknown';
  const message = error.message;
  if (/^(?:Turn prefix )?summarization failed: generation hit the token cap/i.test(message)) return 'output-limit';
  if (/^(?:Turn prefix )?summarization attempted to call a tool/i.test(message)) return 'tool-call';
  switch (providerFailure(message)) {
    case 'provider usage limit': return 'rate-limit';
    case 'authentication error': return 'authentication';
    case 'context limit reached': return 'context-limit';
    case 'request timeout': return 'request-timeout';
    case 'stream ended before completion': return 'stream-ended';
    case 'connection error': return 'connection';
    case 'request rejected': return 'rejected';
    default: return /^(?:Turn prefix )?summarization failed:/i.test(message) ? 'provider' : 'unknown';
  }
}
export type CompactionFailure = ReturnType<typeof compactionFailure> | 'busy';
export type ReportFailure = (category: CompactionFailure) => void;

// Each attempt owns its cancellation signal. An expired attempt cannot extend
// a retry, even if a provider sends more data before it handles cancellation.
export async function compactWithClock(parent: AbortSignal, seconds: number,
  compact: (signal: AbortSignal, advance: () => void, report: ReportFailure) => Promise<string>,
  report: ReportFailure = () => {}) {
  if (parent.aborted) return 'cancelled';
  const timeout = new AbortController();
  const signal = AbortSignal.any([parent, timeout.signal]);
  const duration = seconds * 1000;
  let deadline = performance.now() + duration;
  let active = true;
  function check() {
    if (!active || signal.aborted) return;
    const left = deadline - performance.now();
    if (left <= 0) timeout.abort();
    else timer = setTimeout(check, Math.ceil(left));
  }
  let timer = setTimeout(check, duration);
  function advance() {
    if (!active || signal.aborted) return;
    const now = performance.now();
    if (now >= deadline) timeout.abort();
    else deadline = now + duration;
  }
  try {
    // Do not let a retry mutate the same session until Pi releases it.
    let result: string;
    try { result = await compact(signal, advance, report); }
    catch (error) { report(compactionFailure(error)); result = 'compaction failed'; }
    if (parent.aborted) return 'cancelled';
    return timeout.signal.aborted || performance.now() >= deadline ? 'compaction timed out' : result;
  } finally {
    active = false;
    clearTimeout(timer);
  }
}
