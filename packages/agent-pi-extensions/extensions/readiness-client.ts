import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// This gate applies to automated prompt sources, not to Main or the operator.
const blocksAutomatedPrompt = {
  'peer exchange': false,
  'automatic exchange': true,
  'public response': true,
  publication: true,
  'private conversation': false,
  'participant compaction': false,
  'response retry': false,
} as const;
export type Kind = keyof typeof blocksAutomatedPrompt;
export const blocksPrompt = (kind: Kind) => blocksAutomatedPrompt[kind] === true;
export type Operation = { owner: object; kind: Kind; actor?: string };
export type Report = (owner: object, active: ReadonlySet<Operation>) => void;
type Reply = (allowed: boolean, release?: () => void) => void;
export type Check = { source: string; reserve: boolean; claim(): Reply; reply: Reply };

// Keep the owner's live set independent of the observer's event log. An empty
// report confirms completion. No report does not confirm anything.
export function activities(pi: ExtensionAPI) {
  const owner = {}, active = new Set<Operation>();
  pi.events?.on?.('narada:activity-query', fn => (fn as Report)(owner, new Set(active)));
  return (kind: Kind, actor?: string) => {
    const op = Object.freeze({ owner, kind, actor });
    active.add(op);
    pi.events?.emit('narada:activity-start', op);
    return () => { if (active.delete(op)) pi.events?.emit('narada:activity-end', op); };
  };
}

function noop() {}

export function readiness(pi: ExtensionAPI, source: string) {
  function check(ctx: ExtensionContext, reserve: boolean, legacyBusy = false) {
    // Reserving a prompt must be atomic. Accept exactly one synchronous decision.
    // A late or duplicate responder must not leave a reservation behind.
    const replies: { allowed: boolean; release?: () => void }[] = [];
    let open = true, failed = false, claims = 0;
    let dispatched: unknown;
    const receive: Reply = (allowed, release) => {
      if (open) replies.push({ allowed, release });
      else release?.();
    };
    // Claim before any work that can throw or yield. Legacy synchronous
    // responders claim implicitly when they reply.
    function claim() { if (open) claims++; return receive; }
    try {
      dispatched = pi.events?.emit('narada:readiness', { source, reserve, claim,
        reply(allowed, release) { claim()(allowed, release); },
      } satisfies Check);
    } catch { failed = true; }
    finally { open = false; }
    const decision = replies[0];
    if (!failed && claims === 1 && replies.length === 1 && decision.allowed === true &&
        (reserve ? typeof decision.release === 'function' : decision.release === undefined)) {
      return decision.release ?? noop;
    }
    for (const reply of replies) {
      try { reply.release?.(); } catch { /* Continue to release the other tickets. */ }
    }
    if (failed || claims || replies.length) return undefined;
    // Node's EventEmitter reports no listeners with false. Pi returns void;
    // use its command list to distinguish standalone use from a silent gate.
    const standalone = !pi.events || dispatched === false ||
      (dispatched === undefined && pi.getCommands?.().some(command => command.name === 'readiness') === false);
    if (!standalone || legacyBusy || ctx.isIdle?.() === false || ctx.hasPendingMessages?.()) return undefined;
    return noop;
  }
  return {
    ready: (ctx: ExtensionContext, legacyBusy = false) => !!check(ctx, false, legacyBusy),
    reserve: (ctx: ExtensionContext) => check(ctx, true),
    cancel: () => pi.events?.emit('narada:wait-end', source),
  };
}
