import type { CompactionFailure } from './participant-compaction.js';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { blocksPrompt, type Kind } from './readiness-client.js';
import type { Cause, Diagnostics, OperationName, Outcome, PromptRef } from './participant-diagnostics.js';

const failure = (event: Outcome) => event === 'timeout' || event === 'failed';
const seconds = (ms: number) => `${Math.max(0, Math.floor(ms / 1000))}s`;
const key = 'narada:participant-activity';
export function participantActivity(ctx: ExtensionContext, log: Diagnostics, actors: string[], display: (actor: string) => string,
  measure: (actor: string) => { pending: number; percent?: number; paused: boolean }, visible: () => boolean, now = () => performance.now()) {
  const last = new Map<string, Map<OperationName, Outcome>>();
  const active = new Set<{ actor: string; detail(time: number): string; flush(): void; cancel(): void }>();
  let closed = false;
  function lines(compact: boolean) {
    const time = now();
    return actors.flatMap(actor => {
      const jobs = [...active].filter(op => op.actor === actor);
      const prior = [...(last.get(actor) ?? [])];
      const { pending, percent, paused } = measure(actor);
      if (compact && !visible() && !jobs.length && !pending && !prior.some(([, result]) => failure(result))) return [];
      const outcomes = prior.map(([operation, result]) => {
        const text = `${operation} ${result}`;
        return compact && failure(result) ? ctx.ui.theme.fg('error', text) : text;
      });
      const usage = percent === undefined ? '?' : `${Math.round(percent)}%`;
      return [[display(actor), ...outcomes, ...jobs.map(job => job.detail(time)), ...(paused ? ['Paused'] : !jobs.length ? ['Idle'] : []),
        ...(!jobs.length && !compact ? ['elapsed — · inactive — · left — · retries —'] : []), `${pending} pending`, `context ${usage}`].join(' · ')];
    });
  }
  let previous = '';
  function paint() {
    if (closed || !ctx.hasUI) return;
    try {
      const rows = lines(true), text = rows.join('\n');
      if (previous !== text) ctx.ui.setWidget?.(key, rows.length ? rows : undefined, { placement: 'aboveEditor' });
      previous = text;
    } catch { /* The terminal can close during a request. */ }
  }
  const timer = setInterval(() => { for (const job of active) job.flush(); paint(); }, 1000);
  timer.unref();
  paint();
  return {
    paint, status: () => lines(false).join('\n'),
    start(actor: string, operation: OperationName, kind: Kind, timeout: number | undefined, retry = 0, ref?: PromptRef) {
      const label = blocksPrompt(kind) ? 'Blocking' : 'Background';
      const started = now(), attempt = retry + 1;
      let progress = started;
      const resets = new Map<Cause, { cause: Cause; first: number; last: number; count: number }>();
      const job = {
        actor,
        detail(time: number) {
          const left = timeout === undefined ? '—' : time >= progress + timeout ? 'expired' : `${Math.ceil((progress + timeout - time) / 1000)}s`;
          return `${operation} · ${label} · elapsed ${seconds(time - started)} · inactive ${seconds(time - progress)} · left ${left} · retries ${retry}`;
        },
        flush() {
          for (const reset of resets.values()) log.record(actor, operation, attempt, 'reset', label, ref, reset);
          resets.clear();
        },
        cancel() { end('cancelled'); },
      };
      function end(result: Outcome, category?: CompactionFailure) {
        if (!active.delete(job)) return;
        job.flush();
        log.record(actor, operation, attempt, result, label, ref, undefined, result === 'failed' ? category : undefined);
        if (operation !== 'publication') {
          const history = last.get(actor) ?? new Map<OperationName, Outcome>();
          history.set(operation, result); last.set(actor, history);
        }
        paint();
      }
      if (!closed) { active.add(job); log.record(actor, operation, attempt, 'started', label, ref); paint(); }
      return { end, reset(cause: Cause = 'stream') {
        if (!active.has(job)) return;
        progress = now();
        const time = Date.now();
        const summary = resets.get(cause) ?? { cause, count: 0, first: time, last: time };
        summary.last = time; summary.count++; resets.set(cause, summary);
      } };
    },
    close() {
      closed = true; clearInterval(timer);
      for (const job of active) job.cancel();
      if (ctx.hasUI) try { ctx.ui.setWidget?.(key, undefined); } catch {}
    },
  };
}
