export type ContextEdit =
  | { action: 'window'; size: number }
  | { action: 'exclude' | 'include'; author: string }
  | { action: 'inherit' | 'reset' };
export type ContextPolicy = { window?: number; excluded: Set<string> };

export function applyContext(policies: Map<string, ContextPolicy>, actor: string, edit: ContextEdit) {
  const policy = policies.get(actor) ?? { excluded: new Set<string>() };
  switch (edit.action) {
    case 'reset': policies.delete(actor); return;
    case 'window': policy.window = edit.size; break;
    case 'inherit': delete policy.window; break;
    case 'exclude': policy.excluded.add(edit.author); break;
    case 'include': policy.excluded.delete(edit.author); break;
  }
  policies.set(actor, policy);
}

// Standalone workspace scheduler only. Native participants use live delivery.
export function selectContext<T extends { publication: string; author: string }>(
  rows: T[], actor: string, seen: Set<string> | undefined, policy: ContextPolicy | undefined, limit: number,
) {
  const window = Math.min(limit, policy?.window ?? limit);
  const pending = (row: T) => row.author !== actor && !seen?.has(row.publication);
  const omitted = rows.filter(row => policy?.excluded.has(row.author) && pending(row));
  const eligible = rows.filter(row => !policy?.excluded.has(row.author));
  const first = eligible.findIndex(pending);
  const end = Math.min(eligible.length, first + window);
  return {
    window, omitted, first: eligible[first], count: eligible.filter(pending).length,
    messages: first < 0 ? [] : eligible.slice(Math.max(0, end - window), end),
  };
}
