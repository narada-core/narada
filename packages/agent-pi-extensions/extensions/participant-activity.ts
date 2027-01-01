import { widgetClock, type PanelVisibility } from './participant-progress.js';
import type { CompactionFailure } from './participant-compaction.js';
import type { CallDiagnostic } from './participant-usage.js';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { blocksPrompt, type Kind } from './readiness-client.js';
import type { Cause, Diagnostics, Label, OperationName, Outcome, PromptRef } from './participant-diagnostics.js';

const failure = (event: Outcome) => event === 'timeout' || event === 'failed' || event === 'rejected';
const seconds = (n: number) => `${Math.max(0, n)}s`;
const key = 'narada:participant-activity';
type Reset = { cause: Cause; first: number; last: number; count: number };
type Job = {
  actor: string; operation: OperationName; label: Label; attempt: number; ref?: PromptRef;
  started: number; progress: number; timeout?: number; resets: Map<Cause, Reset>;
};

function detail(job: Job, time: number, compact: boolean) {
  const format = compact ? widgetClock : seconds;
  const elapsed = format(Math.floor((time - job.started) / 1000));
  const restriction = job.label === 'Blocking' ? 'Blocks automated prompts' : 'Background';
  if (job.operation === 'publication') return `Publication pending · ${restriction} · elapsed ${elapsed}`;
  const fields = [job.operation, restriction, `elapsed ${elapsed}`, `inactive ${format(Math.floor((time - job.progress) / 1000))}`];
  if (job.timeout !== undefined) {
    const remaining = job.progress + job.timeout - time;
    fields.push(`left ${remaining <= 0 ? 'expired' : format(Math.ceil(remaining / 1000))}`);
  }
  if (job.attempt > 1) fields.push(`retries ${job.attempt - 1}`);
  return fields.join(' · ');
}

function flush(log: Diagnostics, job: Job) {
  for (const reset of job.resets.values()) log.record(job.actor, job.operation, job.attempt, 'reset', job.label, job.ref, reset);
  job.resets.clear();
}

export function participantActivity(ctx: ExtensionContext, log: Diagnostics, actors: string[], display: (actor: string) => string,
  measure: (actor: string) => { pending: number; percent?: number; paused: boolean }, visibility: PanelVisibility, now = () => performance.now()) {
  const last = new Map<string, Map<OperationName, Outcome>>();
  const active = new Set<Job>();
  let closed = false, previous = '';
  let timer: NodeJS.Timeout | undefined;
  function lines(compact: boolean) {
    const mode = compact ? visibility() : 'all';
    if (mode === 'hidden') return [];
    const time = now();
    return actors.flatMap(actor => {
      const jobs = [...active].filter(op => op.actor === actor);
      const prior = [...(last.get(actor) ?? [])];
      const { pending, percent, paused } = measure(actor);
      if (mode === 'activity' && !jobs.length && !pending && !prior.some(([, result]) => failure(result))) return [];
      const fields = [display(actor)];
      for (const [operation, result] of prior) {
        if (compact && jobs.length && !failure(result)) continue;
        const text = operation === 'publication' ? `Last publication: ${result}` : `${operation} ${result}`;
        fields.push(compact && failure(result) ? ctx.ui.theme.fg('error', text) : text);
      }
      for (const job of jobs) fields.push(detail(job, time, compact));
      if (paused) fields.push('Paused');
      else if (!jobs.length && !pending) fields.push('Idle');
      if (pending || !compact) fields.push(`Pending input IDs: ${pending}`);
      fields.push(`context ${percent === undefined ? '?' : `${Math.round(percent)}%`}`);
      return [fields.join(' · ')];
    });
  }
  function paint(force = false) {
    if (closed || !ctx.hasUI) return;
    try {
      const rows = lines(true), text = rows.join('\n');
      if (force || previous !== text) ctx.ui.setWidget?.(key, rows.length ? rows : undefined, { placement: 'aboveEditor' });
      previous = text;
    } catch { /* The terminal can close during a request. */ }
  }
  function tick() {
    for (const job of active) flush(log, job);
    paint();
  }
  function finish(job: Job, result: Outcome, category?: CompactionFailure, call?: CallDiagnostic) {
    if (!active.delete(job)) return;
    if (!active.size) { clearInterval(timer); timer = undefined; }
    flush(log, job);
    log.record(job.actor, job.operation, job.attempt, result, job.label, job.ref, undefined, result === 'failed' ? category : undefined, call);
    const history = last.get(job.actor) ?? new Map<OperationName, Outcome>();
    history.set(job.operation, result);
    last.set(job.actor, history);
    paint();
  }
  paint();
  return {
    paint, visible: () => !!previous, status: () => lines(false).join('\n'),
    start(actor: string, operation: OperationName, kind: Kind, timeout: number | undefined, retry = 0, ref?: PromptRef) {
      const started = now();
      const job: Job = { actor, operation, label: blocksPrompt(kind) ? 'Blocking' : 'Background', attempt: retry + 1,
        ref, started, progress: started, timeout, resets: new Map() };
      if (!closed) {
        active.add(job);
        timer ??= setInterval(tick, 1000).unref();
        log.record(actor, operation, job.attempt, 'started', job.label, ref);
        paint();
      }
      return {
        end(result: Outcome, category?: CompactionFailure, call?: CallDiagnostic) { finish(job, result, category, call); },
        reset(cause: Cause = 'stream') {
          if (!active.has(job)) return;
          job.progress = now();
          const time = Date.now();
          const summary = job.resets.get(cause) ?? { cause, count: 0, first: time, last: time };
          summary.last = time; summary.count++; job.resets.set(cause, summary);
        },
      };
    },
    close() {
      closed = true;
      for (const job of active) finish(job, 'cancelled');
      if (ctx.hasUI) try { ctx.ui.setWidget?.(key, undefined); } catch {}
    },
  };
}
