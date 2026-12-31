import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

export type Kind = 'peer exchange' | 'automatic exchange' | 'public response' | 'publication' | 'private conversation' | 'participant compaction' | 'response retry';
export const blocksPrompt = (kind: Kind) => ['public response', 'automatic exchange', 'publication'].includes(kind);
export type Operation = { owner: object; kind: Kind; actor?: string };
export type Report = (owner: object, active: ReadonlySet<Operation>) => void;
export type Check = { source: string; reserve: boolean; reply(allowed: boolean, release?: () => void): void };

// Keep the owner's live set independent of the observer's event log. An empty
// report confirms completion. No report does not confirm anything.
export function activities(pi: ExtensionAPI) {
  const owner = {}, active = new Set<Operation>();
  pi.events?.on?.('narada:activity-query', fn => (fn as Report)(owner, active));
  return (kind: Kind, actor?: string) => {
    const op = { owner, kind, actor };
    active.add(op);
    pi.events?.emit('narada:activity-start', op);
    return () => { if (active.delete(op)) pi.events?.emit('narada:activity-end', op); };
  };
}

export function readiness(pi: ExtensionAPI, source: string) {
  function check(ctx: ExtensionContext, reserve: boolean, legacyBusy = false) {
    let result: boolean | undefined, release = () => {};
    pi.events?.emit('narada:readiness', { source, reserve, reply(allowed, cancel) {
      result = allowed;
      if (cancel) release = cancel;
    } } satisfies Check);
    // Standalone installations can load a single source without the package.
    return (result ?? (!legacyBusy && ctx.isIdle?.() !== false && !ctx.hasPendingMessages?.())) ? release : undefined;
  }
  return {
    ready: (ctx: ExtensionContext, legacyBusy = false) => !!check(ctx, false, legacyBusy),
    reserve: (ctx: ExtensionContext) => check(ctx, true),
    cancel: () => pi.events?.emit('narada:wait-end', source),
  };
}
