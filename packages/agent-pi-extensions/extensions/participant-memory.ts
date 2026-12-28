import { readFileSync, rmSync } from 'node:fs';
import { saveParticipantConfig } from './participant-settings.js';

export type PublicFact = { author: string; text: string };
type Stored = PublicFact & { leaf: string };

// Only submission rows enter this file. Session entries supply IDs, never text.
export function publicMemory(dir: string, path: string, branch: () => Set<string>, allowed: (author: string) => boolean) {
  let facts: Stored[] = [];
  function clear() {
    rmSync(path, { force: true });
    facts = [];
  }
  function save(next: Stored[]) {
    if (!next.length) return clear();
    saveParticipantConfig(dir, path, next);
    facts = next;
  }
  return {
    clear,
    restore(): PublicFact[] {
      let stored: Stored[];
      try { stored = JSON.parse(readFileSync(path, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      if (!Array.isArray(stored) || stored.some(f => !f || typeof f.leaf !== 'string' || typeof f.text !== 'string' ||
        typeof f.author !== 'string' || !/^[OA-J]$/.test(f.author))) throw Error('Invalid public memory.');
      const selected = branch();
      const kept = stored.filter(f => selected.has(f.leaf) && allowed(f.author));
      if (kept.length !== stored.length) save(kept);
      else facts = kept;
      return facts.map(({ author, text }) => ({ author, text }));
    },
    remember(leaf: string | null, fact: PublicFact) {
      if (!leaf || !allowed(fact.author) || !branch().has(leaf)) return;
      save([...facts, { leaf, author: fact.author, text: fact.text }]);
    },
  };
}
