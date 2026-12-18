export type PublicationMode = 'allow' | 'approve' | 'deny';
export type Draft = Readonly<{ actor: string; text: string }>;

// Review in arrival order. No decision releases a draft implicitly.
export function publicationPolicy<T extends Draft = Draft>(actors: string[], capacity: (actor: string) => number = () => 1) {
  const modes = new Map(actors.map(actor => [actor, 'allow' as PublicationMode]));
  const pending = new Map<string, T[]>();
  function mode(actor: string) {
    const value = modes.get(actor);
    if (!value) throw Error('Unknown side participant');
    return value;
  }
  return {
    mode,
    set(actor: string, value: PublicationMode) {
      mode(actor);
      if (!['allow', 'approve', 'deny'].includes(value)) throw Error('Use allow, approve or deny');
      if (value !== mode(actor)) pending.delete(actor);
      modes.set(actor, value);
    },
    propose(draft: T) {
      const decision = mode(draft.actor);
      if (decision === 'approve') {
        const queue = pending.get(draft.actor) ?? [];
        if (queue.length < capacity(draft.actor)) queue.push(Object.freeze({ ...draft }));
        pending.set(draft.actor, queue);
      }
      return decision;
    },
    count(actor: string) { mode(actor); return pending.get(actor)?.length ?? 0; },
    pending(actor: string) { mode(actor); return pending.get(actor)?.[0]; },
    take(draft: T) {
      const queue = pending.get(draft.actor);
      if (mode(draft.actor) !== 'approve' || queue?.[0] !== draft) throw Error('Draft no longer available');
      queue.shift();
      return draft;
    },
  };
}
