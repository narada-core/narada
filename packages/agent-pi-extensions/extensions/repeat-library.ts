import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { eligible, type Plan } from './repeat-cycle.js';
import { sectionMenu } from './section-menu.js';

// Names are display labels, never paths. Each sequence has its own file so
// independent sessions can add sequences without replacing a shared index.
export type Sequence = { id: string; name: string; plan: Plan };
const validName = (name: unknown): name is string => typeof name === 'string' && !!name.trim() && name.length <= 80 && !/\p{C}/u.test(name);

export async function newSequence(ctx: ExtensionContext) {
  while (true) {
    const name = (await ctx.ui.input('Sequence name · Saved in this Pi profile as plain text'))?.trim();
    if (!name) return;
    if (validName(name)) return { id: randomUUID(), name, plan: { prompts: [] as string[], total: 0, notify: false, compactEvery: 0 } };
    ctx.ui.notify('Use up to 80 printable characters.', 'warning');
  }
}

export function storeSequence(dir: string, sequence: Sequence) {
  const path = join(dir, sequence.id + '.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ name: sequence.name, plan: sequence.plan }), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export async function pickSequence(ctx: ExtensionContext, dir: string, limit: number) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries: Sequence[] = [];
  for (const file of readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
    try {
      const { name, plan } = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      const { prompts, total, notify, compactEvery } = plan;
      if (!validName(name) || !Array.isArray(prompts) || !prompts.length || !prompts.every(eligible) ||
          !Number.isInteger(total) || total < 1 || total > limit || total % prompts.length || typeof notify !== 'boolean' ||
          !Number.isInteger(compactEvery) || compactEvery < 0 || compactEvery >= total) throw Error();
      entries.push({ id: file.slice(0, -5), name, plan: { prompts, total, notify, compactEvery } });
    } catch { ctx.ui.notify(`Cannot read saved sequence: ${file}`, 'warning'); }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  while (entries.length) {
    const rows = entries.map(({ name, plan }, i) => {
      const label = `${i + 1}. ${name}`;
      const detail = `${plan.prompts.length} prompt${plan.prompts.length === 1 ? '' : 's'} × ${plan.total / plan.prompts.length} cycle${plan.total === plan.prompts.length ? '' : 's'}`
        + (plan.compactEvery ? ` · Compact every ${plan.compactEvery}` : '') + (plan.notify ? ' · Notify' : '');
      return { label, detail, section: 'Sequences', value: `${label} · ${detail}` };
    });
    const selected = await sectionMenu(ctx.ui, 'Saved sequences · This Pi profile', [...rows, { label: 'Close', section: '' }]);
    if (!selected || selected === 'Close') return;
    const i = rows.findIndex(row => row.value === selected), entry = entries[i];
    if (!entry) return;
    const action = await ctx.ui.select(entry.name, ['Review and run', 'Edit a copy', 'Delete', 'Back']);
    if (action === 'Review and run') return { entry, review: true };
    if (action === 'Edit a copy') {
      const copy = await newSequence(ctx);
      if (copy) return { entry: { ...copy, plan: entry.plan }, review: false };
    }
    if (action === 'Delete' && await ctx.ui.confirm(`Delete ${entry.name}?`, 'Remove this sequence from all chats in this Pi profile. Saved runs stay in their chats.')) {
      rmSync(join(dir, entry.id + '.json'));
      entries.splice(i, 1);
    }
  }
  ctx.ui.notify('No saved sequences in this Pi profile.', 'info');
  return undefined;
}
