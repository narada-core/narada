import { selectContext, type ContextEdit } from './context.js';
import { project, transcript } from './projections.js';
import type { openWorkspace, RunOutcome, NonPublication } from './sqlite.js';

type Host = ReturnType<typeof openWorkspace>;
type Member = ReturnType<Host['workspace']['bind']>;
type Messages = ReturnType<Member['open']>;
export type Turn = {
  actor: string;
  room: string;
  messages: Messages;
  pendingIndexes: number[];
  signal: AbortSignal;
  list(): ReturnType<Member['list']>;
  create(title: string, members: string[], parent?: string): string;
  send(room: string, text: string, recipients?: readonly string[]): string;
  invite(room: string, participant: string): void;
  leave(room: string): void;
};
// Returning without a send is a silent turn. Adapters must cancel provider I/O
// on abort; they never receive the journal, operator, or another actor's handle.
export type Model = (turn: Turn) => Promise<void | NonPublication> | void | NonPublication;
type Limits = { runs?: number; actions?: number; timeoutMs?: number; messages?: number;
  preferences?: { runs(): number; timeoutMs(actor: string): number; listOrder(): boolean; live: ReadonlySet<string> } };
type Job = { actor: string; room: string; messages: Messages; pendingIndexes: number[]; count: number; oldest: number };

// Derive work from current delivery permissions and durable input receipts.
// A failed or interrupted request is not an invitation to send it again.
function queue(host: Host, models: Map<string, Model>, limit: number, preferences?: Limits['preferences']) {
  const state = project(host.workspace.history().flatMap(batch => batch.events));
  const history = host.runs.history();
  const seen = new Map<string, Set<string>>();
  const last = new Map<string, number>();
  history.forEach((run, i) => {
    const inputs = seen.get(run.actor) ?? new Set<string>();
    for (const id of run.inputs) inputs.add(id);
    seen.set(run.actor, inputs);
    last.set(run.actor, i);
  });
  const jobs: Job[] = [];
  const order = new Map([...state.publications.keys()].map((id, i) => [id, i]));
  for (const [room, scope] of state.rooms) {
    for (const actor of scope.members) {
      if (!models.has(actor)) continue;
      const rows = transcript(state, actor, room, 'member');
      const policy = scope.contexts.get(actor);
      // Live participants can only consume this exchange's authorized publications once.
      // Do not use a persisted window or fill unused space from the journal.
      const live = preferences && rows.filter(row => preferences.live.has(row.publication) &&
        row.author !== actor && !policy?.excluded.has(row.author) && !seen.get(actor)?.has(row.publication));
      const { first, messages, count } = live ? { first: live[0], messages: live, count: live.length }
        : selectContext(rows, actor, seen.get(actor), policy, limit);
      if (!first) continue;
      const pendingIndexes = messages.flatMap((row, i) =>
        row.author !== actor && !seen.get(actor)?.has(row.publication) ? [i] : []);
      jobs.push({ actor, room, messages, pendingIndexes, count, oldest: order.get(first.publication)! });
    }
  }
  // Least recently served participant first, then their oldest pending room.
  if (preferences?.listOrder()) {
    const order = [...models.keys()];
    jobs.sort((a, b) => order.indexOf(a.actor) - order.indexOf(b.actor) || a.oldest - b.oldest);
  } else jobs.sort((a, b) => (last.get(a.actor) ?? -1) - (last.get(b.actor) ?? -1) || a.oldest - b.oldest);
  return { jobs, blocked: history.some(run => run.status === 'needs-review' || run.status === 'running') };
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
  let active: AbortController | undefined;
  let pumping: Promise<void> | undefined;

  async function execute(job: Job, id: string) {
    const { actor, room } = job;
    const member = host.workspace.bind(actor);
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    let used = 0, sent = false;
    const duration = limits.preferences?.timeoutMs(actor) ?? timeoutMs;
    const deadline = performance.now() + duration;
    function action() {
      signal.throwIfAborted();
      if (performance.now() >= deadline || ++used > actions) {
        controller.abort(Error('Turn limit reached'));
        signal.throwIfAborted();
      }
      return `${id}:${used}`;
    }
    const turn: Turn = {
      actor, room, messages: job.messages, pendingIndexes: job.pendingIndexes, signal,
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
    const timeout = setTimeout(() => controller.abort(Error('Turn timed out')), duration);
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
      outcome = sent ? 'completed' : 'silent';
      if (!sent && typeof result === 'string') reason = result;
    } catch {
      outcome = signal.reason === 'paused' ? 'abandoned' : 'failed';
    } finally {
      clearTimeout(timeout);
      controller.abort(Error('Turn closed'));
      active = undefined;
    }
    host.runs.finish(id, outcome, reason);
  }

  async function drain(only?: string) {
    try {
      while (!paused && remaining > 0) {
        const started = host.runs.startNext(() => {
          const { jobs, blocked } = queue(host, models, messages, limits.preferences);
          if (blocked) return;
          const job = only ? jobs.find(j => j.actor === only) : jobs[0];
          if (!job) return;
          return { ...job, inputs: job.messages.map(row => row.publication) };
        });
        if (!started) return;
        remaining--;
        await execute(started.job, started.id);
      }
    } finally {
      pumping = undefined;
    }
  }
  function pump(only?: string) {
    // Set the shared promise before inspecting the queue, even if it is empty.
    return pumping ??= Promise.resolve().then(() => drain(only));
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
      const { jobs, blocked } = queue(host, models, messages, limits.preferences);
      const state = pumping ? 'running' : blocked ? 'review' : paused ? 'paused' : !remaining ? 'limit' : 'idle';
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
    async pause() {
      paused = true;
      active?.abort('paused');
      await pumping;
    },
    // A direct address must not wake peers. Leave their pending deliveries intact.
    async resume(only?: string) {
      if (pumping) throw Error('Scheduler is busy');
      if (queue(host, models, messages, limits.preferences).blocked) throw Error('Review unfinished runs before resuming');
      paused = false;
      remaining = limits.preferences?.runs() ?? runs;
      await pump(only);
    },
  };
}
