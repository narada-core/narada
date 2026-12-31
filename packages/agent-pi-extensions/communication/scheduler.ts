import { selectContext, type ContextEdit } from './context.js';
import { project, transcript } from './projections.js';
import type { openWorkspace, RunOutcome, NonPublication } from './sqlite.js';

type Host = ReturnType<typeof openWorkspace>;
type Member = ReturnType<Host['workspace']['bind']>;
type Messages = ReturnType<Member['open']>;
export type StartActivity = (operation: 'response' | 'compaction') => (cause?: 'stream' | 'tool' | 'result') => boolean | void;
export type Turn = {
  actor: string;
  room: string;
  messages: Messages;
  pendingIndexes: number[];
  signal: AbortSignal;
  startActivity: StartActivity;
  retry: boolean;
  list(): ReturnType<Member['list']>;
  create(title: string, members: string[], parent?: string): string;
  send(room: string, text: string, recipients?: readonly string[]): string;
  invite(room: string, participant: string): void;
  leave(room: string): void;
};
// A native submission completes the turn without a separate room send.
// A valid proposal can complete without a send. Store its disposition separately.
// Adapters must cancel provider I/O
// on abort; they never receive the journal, operator, or another actor's handle.
type Result = void | NonPublication | 'submitted' | 'publication denied';
export type Model = (turn: Turn) => Promise<Result> | Result;
export type RunProgress = { actor: string; state: 'running'; queued: string[] }
  | { actor: string; state: RunOutcome | 'timed out' | 'compaction timed out'; reason?: NonPublication };
type Limits = { defer?(actor: string, messages: Messages): boolean; progress?(event: RunProgress): void; runs?: number; actions?: number; timeoutMs?: number; messages?: number;
  preferences?: { eligible?(actor: string): boolean; parallel?(): boolean; runs(): number; timeoutMs(actor: string): number; compactionTimeoutMs?(actor: string): number; listOrder(): boolean; nativeInputs?: boolean; live: ReadonlySet<string> } };
type Job = { actor: string; room: string; messages: Messages; pendingIndexes: number[]; count: number; oldest: number };

// Derive work from current delivery permissions and durable input receipts.
// A failed or interrupted request is not an invitation to send it again.
function queue(host: Host, models: Map<string, Model>, limit: number, preferences?: Limits['preferences'], owned?: ReadonlySet<string>, replay?: { actor: string; inputs: ReadonlySet<string> }) {
  const state = project(host.workspace.history().flatMap(batch => batch.events));
  const history = host.runs.history();
  const seen = new Map<string, Set<string>>();
  const last = new Map<string, number>();
  history.forEach((run, i) => {
    const inputs = seen.get(run.actor) ?? new Set<string>();
    for (const id of run.inputs) if (replay?.actor !== run.actor || !replay.inputs.has(id)) inputs.add(id);
    seen.set(run.actor, inputs);
    last.set(run.actor, i);
  });
  const jobs: Job[] = [];
  const order = new Map([...state.publications.keys()].map((id, i) => [id, i]));
  for (const [room, scope] of state.rooms) {
    for (const actor of scope.members) {
      if (!models.has(actor) || preferences?.eligible?.(actor) === false) continue;
      const rows = transcript(state, actor, room, 'member');
      const policy = scope.contexts.get(actor);
      // Live participants can only consume this exchange's authorized publications once.
      // Do not use a persisted window or fill unused space from the journal.
      const live = preferences && rows.filter(row => preferences.live.has(row.publication) &&
        (preferences.nativeInputs || row.author !== actor) && !policy?.excluded.has(row.author) && !seen.get(actor)?.has(row.publication));
      const { first, messages, count } = live ? { first: live[0], messages: live, count: live.length }
        : selectContext(rows, actor, seen.get(actor), policy, limit);
      if (!first) continue;
      const pendingIndexes = messages.flatMap((row, i) =>
        (preferences?.nativeInputs || row.author !== actor) && !seen.get(actor)?.has(row.publication) ? [i] : []);
      jobs.push({ actor, room, messages, pendingIndexes, count, oldest: order.get(first.publication)! });
    }
  }
  // Least recently served participant first, then their oldest pending room.
  if (preferences?.listOrder()) {
    const order = [...models.keys()];
    jobs.sort((a, b) => order.indexOf(a.actor) - order.indexOf(b.actor) || a.oldest - b.oldest);
  } else jobs.sort((a, b) => (last.get(a.actor) ?? -1) - (last.get(b.actor) ?? -1) || a.oldest - b.oldest);
  return { jobs, blocked: history.some(run => run.status === 'needs-review' || (run.status === 'running' && !owned?.has(run.id))) };
}

export function createScheduler(host: Host, adapters: ReadonlyMap<string, Model>, limits: Limits = {}) {
  const models = new Map(adapters);
  const operator = host.workspace.bind(host.operator);
  for (const actor of models.keys()) {
    if (actor === host.operator) throw Error('Operator cannot be automated');
    host.workspace.bind(actor);
  }
  const { runs = 6, actions = 8, timeoutMs = 30_000, messages = 32 } = limits;
  for (const n of [runs, actions, timeoutMs, messages]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) throw Error('Invalid scheduler limit');
  }
  let remaining = 0;
  let paused = true; // Opening a workspace never resumes execution.
  const active = new Map<string, AbortController>();
  let pumping: Promise<void> | undefined;

  const lanes = new Map<string, Promise<void>>();
  const owned = new Set<string>();
  const background = new Set<Promise<void>>();
  async function execute(job: Job, id: string, progress = limits.progress, retry = false) {
    const { actor, room } = job;
    const member = host.workspace.bind(actor);
    const controller = new AbortController();
    active.set(actor, controller);
    owned.add(id);
    const { signal } = controller;
    let used = 0, sent = false;
    const responseMs = limits.preferences?.timeoutMs(actor) ?? timeoutMs;
    let deadline = Infinity;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const responseExpired = Error('Turn timed out'), compactionExpired = Error('Compaction timed out');
    let expired = responseExpired;
    let operationId = 0;
    const startActivity: StartActivity = operation => {
      if (performance.now() >= deadline) controller.abort(expired);
      if (signal.aborted) return () => {};
      clearTimeout(timeout);
      const duration = operation === 'compaction' ? limits.preferences?.compactionTimeoutMs?.(actor) ?? responseMs : responseMs;
      expired = operation === 'compaction' ? compactionExpired : responseExpired;
      deadline = performance.now() + duration;
      const owner = ++operationId;
      // Progress changes only the deadline. Do not allocate a timer per token.
      const check = () => {
        if (signal.aborted || owner !== operationId) return;
        const remaining = deadline - performance.now();
        if (remaining <= 0) controller.abort(expired);
        else timeout = setTimeout(check, Math.ceil(remaining));
      };
      timeout = setTimeout(check, duration);
      return () => {
        if (signal.aborted || owner !== operationId) return;
        const now = performance.now();
        if (now >= deadline) return controller.abort(expired);
        deadline = now + duration;
        return true;
      };
    };
    function action() {
      signal.throwIfAborted();
      if (performance.now() >= deadline) controller.abort(expired);
      if (++used > actions) {
        controller.abort(Error('Turn limit reached'));
      }
      signal.throwIfAborted();
      return `${id}:${used}`;
    }
    const turn: Turn = {
      actor, room, messages: job.messages, pendingIndexes: job.pendingIndexes, signal, startActivity, retry,
      list() { action(); return member.list(); },
      create(title, participants, parent = room) { return member.create(action(), title, participants, parent); },
      send(destination, text, recipients) {
        const result = member.send(action(), destination, text, recipients);
        sent = true;
        return result;
      },
      invite(destination, participant) { member.invite(action(), destination, participant); },
      leave(destination) { member.leave(action(), destination); },
    };
    startActivity('response');
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    let outcome: RunOutcome, reason: NonPublication | undefined;
    try {
      const result = await Promise.race([aborted, Promise.resolve().then(() => {
        signal.throwIfAborted();
        return models.get(actor)!(turn);
      })]);
      signal.throwIfAborted();
      outcome = sent || result === 'submitted' || result === 'publication denied' || result === 'discarded' || result === 'held' ? 'completed' : 'silent';
      if (!sent && typeof result === 'string' && result !== 'submitted') reason = result === 'publication denied' ? 'denied' : result;
    } catch {
      outcome = signal.reason === 'paused' ? 'abandoned' : 'failed';
    } finally {
      clearTimeout(timeout);
      controller.abort(Error('Turn closed'));
      active.delete(actor);
      owned.delete(id);
    }
    host.runs.finish(id, outcome, reason);
    const state = signal.reason === compactionExpired ? 'compaction timed out'
      : signal.reason === responseExpired ? 'timed out' : outcome;
    progress?.({ actor, state, reason });
  }

  // Deferred inputs have no run receipt yet. Recheck delivery when the owner
  // submits the combined publication IDs, not the original message text.
  const ready = (job: Job) => !limits.defer?.(job.actor, job.messages);
  async function drain(only?: string, replay?: ReadonlySet<string>) {
    try {
      if (!only && !paused && remaining > 0 && limits.preferences?.parallel?.()) {
        const batch = host.runs.startBatch(() => {
          const { jobs, blocked } = queue(host, models, messages, limits.preferences, owned);
          if (blocked) return [];
          // One request per actor. A peer reply cannot add work to this round.
          const selected = new Map<string, Job>();
          for (const job of jobs) {
            if (!selected.has(job.actor) && ready(job)) selected.set(job.actor, job);
            if (selected.size === remaining) break;
          }
          return [...selected.values()].map(job => ({ ...job, inputs: job.messages.map(row => row.publication) }));
        });
        remaining -= batch.length;
        const results = await Promise.allSettled(batch.map(async ({ job, id }) => {
          limits.progress?.({ actor: job.actor, state: 'running', queued: [] });
          await execute(job, id);
        }));
        for (const result of results) if (result.status === 'rejected') throw result.reason;
        return;
      }
      while (!paused && remaining > 0) {
        let queued: string[] = [];
        const started = host.runs.startNext(() => {
          const { jobs, blocked } = queue(host, models, messages, limits.preferences, owned, only && replay ? { actor: only, inputs: replay } : undefined);
          if (blocked) return;
          const job = jobs.find(j => (!only || j.actor === only) && ready(j));
          if (!job) return;
          if (!only && limits.progress) queued = jobs.slice(1, remaining).map(j => j.actor);
          return { ...job, inputs: job.messages.map(row => row.publication) };
        });
        if (!started) return;
        remaining--;
        limits.progress?.({ actor: started.job.actor, state: 'running', queued });
        await execute(started.job, started.id);
        if (replay) return;
      }
    } finally {
      pumping = undefined;
    }
  }
  function pump(only?: string, replay?: ReadonlySet<string>) {
    // Set the shared promise before inspecting the queue, even if it is empty.
    return pumping ??= Promise.resolve().then(() => drain(only, replay));
  }
  function delivered(room: string, actor: string) {
    if (!models.has(actor)) throw Error('Unknown model');
    const state = project(host.workspace.history().flatMap(batch => batch.events));
    const scope = state.rooms.get(room);
    if (!scope) throw Error('Conversation unavailable');
    const policy = scope.contexts.get(actor);
    const rows = scope.members.has(actor) ? transcript(state, actor, room, 'member') : [];
    return { policy, rows };
  }
  return {
    context(room: string, actor: string) {
      const { policy, rows } = delivered(room, actor);
      const seen = new Set(host.runs.history().flatMap(run => run.actor === actor ? run.inputs : []));
      const { window, omitted } = selectContext(rows, actor, seen, policy, messages);
      const excluded = [...(policy?.excluded ?? [])];
      return { window, ...(limits.preferences && { inherited: !policy?.window }), excluded, omitted: omitted.length,
        byAuthor: Object.fromEntries(excluded.map(id => [id, omitted.filter(row => row.author === id).length])) };
    },
    setContext(operation: string, room: string, actor: string, edit: ContextEdit) {
      if (!models.has(actor)) throw Error('Unknown model');
      if (edit.action === 'window' && edit.size > messages) throw Error(`Maximum context window: ${messages}`);
      return host.workspace.setContext(operation, room, actor, edit);
    },
    status() {
      const { jobs, blocked } = queue(host, models, messages, limits.preferences, owned);
      const state = pumping || lanes.size || background.size ? 'running' : blocked ? 'review' : paused ? 'paused' : !remaining ? 'limit' : 'idle';
      return { state, remaining, pending: jobs.map(({ actor, room, count }) => ({ actor, room, count })) };
    },
    async send(operation: string, room: string, text: string, recipients?: readonly string[]) {
      const retry = host.workspace.history().some(b => b.actor === host.operator && b.operation === operation);
      const publication = operator.send(operation, room, text, recipients);
      if (!retry && !paused) {
        remaining = limits.preferences?.runs() ?? runs;
        await pump();
      }
      return publication;
    },
    // An approved model post can wake a peer, but cannot replenish the run budget.
    async continuePending() {
      if (!paused && remaining > 0) await pump();
    },
    // Retry only the supplied failed request. Do not join the foreground lane,
    // replenish the budget or reuse the expired turn's capabilities.
    async retry(actor: string, live: ReadonlySet<string>, progress: NonNullable<Limits['progress']>) {
      if (paused || active.has(actor) || !limits.preferences || !live.size) return;
      const prefs = { ...limits.preferences, live, eligible: (id: string) => id === actor };
      const started = host.runs.startNext(() => {
        const previous = host.runs.history().reverse().find(run => run.actor === actor);
        if (previous?.status !== 'failed' || previous.inputs.length !== live.size || previous.inputs.some(id => !live.has(id))) return;
        const { jobs, blocked } = queue(host, models, messages, prefs, owned, { actor, inputs: live });
        const job = jobs[0];
        if (blocked || !job || job.messages.length !== live.size) return;
        return { ...job, inputs: job.messages.map(row => row.publication) };
      });
      if (!started) return;
      const task = execute(started.job, started.id, progress, true);
      background.add(task);
      try { await task; } finally { background.delete(task); }
    },
    peerSpeakers(recipients: string[]) {
      const prefs = limits.preferences;
      if (!prefs) return [];
      if (!prefs.listOrder()) {
        const last = new Map(host.runs.history().map((run, index) => [run.actor, index]));
        recipients.sort((a, b) => (last.get(a) ?? -1) - (last.get(b) ?? -1));
      }
      return recipients.slice(0, prefs.runs());
    },
    // A peer request owns only its recipient. It cannot change the foreground
    // pump, the live input set or the remaining speaker count of that pump.
    async peer(actor: string, live: ReadonlySet<string>, eligible: () => boolean, begin: () => void) {
      if (!limits.preferences) return;
      const prefs = { ...limits.preferences, live, eligible: (id: string) => id === actor && eligible() };
      while (!paused && active.has(actor)) {
        const signal = active.get(actor)!.signal;
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (paused || !eligible()) return;
      const started = host.runs.startNext(() => {
        const { jobs, blocked } = queue(host, models, messages, prefs, owned);
        const job = jobs[0];
        if (blocked || !job || !ready(job)) return;
        return { ...job, inputs: job.messages.map(row => row.publication) };
      });
      if (!started) return;
      begin();
      const task = execute(started.job, started.id, () => {});
      background.add(task);
      try { await task; } finally { background.delete(task); }
    },
    cancelActor(actor: string) { active.get(actor)?.abort('paused'); },
    async pause() {
      paused = true;
      for (const controller of active.values()) controller.abort('paused');
      await Promise.allSettled([...lanes.values(), ...background]);
      await pumping;
    },
    // Select speakers once per Main reply. A busy speaker waits only for its own
    // previous request. Recheck permissions and receipts before recording a run.
    async parallelRound(live: ReadonlySet<string>, eligible: (actor: string) => boolean, progress: NonNullable<Limits['progress']>) {
      if (pumping || !limits.preferences) throw Error('Parallel scheduling unavailable');
      const prefs = { ...limits.preferences, live, eligible };
      const pending = (inputs = live) => queue(host, models, messages, { ...prefs, live: inputs }, owned);
      const { jobs, blocked } = pending();
      if (blocked) throw Error('Review unfinished runs before resuming');
      paused = false;
      const speakers = [...new Set(jobs.map(j => j.actor))].slice(0, prefs.runs());
      const waiting = new Set(speakers);
      const tasks = speakers.map(actor => {
        const previous = lanes.get(actor);
        // Revocation can shrink a queued delivery, but a later grant cannot
        // add content that was unavailable in the original snapshot.
        const inputs = new Set(jobs.find(job => job.actor === actor)!.messages.map(row => row.publication));
        const task = (previous ?? Promise.resolve()).then(async () => {
          if (paused || !eligible(actor)) return;
          const started = host.runs.startNext(() => {
            const { jobs, blocked } = pending(inputs);
            if (blocked) throw Error('Review unfinished runs before resuming');
            const job = jobs.find(j => j.actor === actor);
            if (!job || !ready(job)) return;
            return { ...job, inputs: job.messages.map(row => row.publication) };
          });
          if (!started) return;
          waiting.delete(actor);
          progress({ actor, state: 'running', queued: [...waiting] });
          await execute(started.job, started.id, progress);
        }).finally(() => { if (lanes.get(actor) === task) lanes.delete(actor); });
        lanes.set(actor, task);
        return task;
      });
      for (const result of await Promise.allSettled(tasks)) if (result.status === 'rejected') throw result.reason;
    },
    // A direct address must not wake peers. Leave their pending deliveries intact.
    async resume(only?: string, replay?: ReadonlySet<string>) {
      if (pumping || lanes.size) throw Error('Scheduler is busy');
      if (queue(host, models, messages, limits.preferences, owned).blocked) throw Error('Review unfinished runs before resuming');
      paused = false;
      remaining = limits.preferences?.runs() ?? runs;
      await pump(only, replay);
    },
  };
}
