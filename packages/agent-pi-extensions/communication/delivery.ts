export type DeliveryAction = 'allow' | 'deny' | 'reset';
export type DeliveryRules = Map<string, Map<string, Exclude<DeliveryAction, 'reset'>>>;

// Canonicalize before fingerprinting. Membership and rules are checked only on a new write.
export function selection(ids?: readonly string[]): string[] | undefined {
  if (ids === undefined) return;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
      Array.from(ids).some(id => typeof id !== 'string' || !id.trim())) {
    throw Error('Invalid recipient list');
  }
  return [...ids].sort();
}

export function recipients(room: { members: Set<string>; rules: DeliveryRules }, author: string, selected?: string[]) {
  const rules = room.rules.get(author);
  const targets = selected && new Set(selected);
  for (const id of targets ?? []) {
    if (id === author || !room.members.has(id) || rules?.get(id) === 'deny') throw Error('Recipient unavailable');
  }
  return [...room.members].filter(id => id === author ||
    (rules?.get(id) !== 'deny' && (!targets || targets.has(id))));
}
