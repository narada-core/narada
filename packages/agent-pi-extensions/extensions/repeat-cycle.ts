import { randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

export const MAX_ITERATIONS = 200;
export const operatorEntry = 'narada:cycle-input-v1';
const planEntry = 'narada:cycle-plan-v1';
const progressEntry = 'narada:cycle-progress-v1';
export const eligible = (text: unknown): text is string => typeof text === 'string' && !!text.trim() && !text.trimStart().startsWith('/');
export type Plan = { prompts: string[]; recipients?: (string | null)[]; total: number; compactEvery: number; notify: boolean };
export type StepOutcome = 'response' | 'intentional silence' | 'unavailable' | 'prohibited' | 'limit' | 'retry pending' | 'retry timed out' | 'failed';
type Progress = { id: string; completed: number; closed: boolean; phase?: 'recipient' | 'conversation' | 'stopped' };
export type Snapshot = Plan & Progress;

// The message role alone cannot distinguish direct input from automatic submissions.
export function selectPrompts(ctx: ExtensionContext, recent: string[], count: number) {
  const branch = ctx.sessionManager?.getBranch();
  if (!branch) return recent.slice(-count);
  const prompts: string[] = [];
  for (let i = branch.length - 1; i >= 0 && prompts.length < count; i--) {
    const e = branch[i];
    if (e.type === 'custom' && e.customType === operatorEntry && eligible(e.data)) prompts.push(e.data);
  }
  return prompts.reverse();
}

export function savePlan(pi: ExtensionAPI, plan: Plan, completed: number) {
  const snapshot = { ...plan, id: randomUUID(), completed, closed: false };
  pi.appendEntry(planEntry, { ...snapshot });
  return snapshot;
}

// A recipient outcome releases the step, not the conversation. A late retry
// writes a separate entry and cannot change the position of this or another plan.
export function checkpoint(pi: ExtensionAPI, snapshot: Snapshot, completed: number, phase: NonNullable<Progress['phase']>, outcome?: StepOutcome) {
  const closed = phase === 'stopped' || (phase === 'conversation' && completed === snapshot.total);
  const progress = { id: snapshot.id, completed, closed, phase, ...(outcome && { outcome }) };
  pi.appendEntry(progressEntry, progress);
  Object.assign(snapshot, progress);
}

export function latest(ctx: ExtensionContext): Snapshot | undefined {
  const branch = ctx.sessionManager.getBranch();
  let progress: Progress | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type !== 'custom') continue;
    if (e.customType === progressEntry && !progress) progress = e.data as Progress;
    if (e.customType !== planEntry) continue;
    const plan = e.data as Snapshot;
    if (!plan || typeof plan.id !== 'string' || !Array.isArray(plan.prompts) || !plan.prompts.length ||
      (plan.recipients !== undefined && (!Array.isArray(plan.recipients) || plan.recipients.length !== plan.prompts.length ||
        plan.recipients.some(id => id !== null && (typeof id !== 'string' || !id)))) ||
      !plan.prompts.every(eligible) || !Number.isInteger(plan.total) || plan.total < 1 || plan.total > MAX_ITERATIONS ||
      plan.total % plan.prompts.length || typeof plan.notify !== 'boolean' || !Number.isInteger(plan.compactEvery) ||
      plan.compactEvery < 0 || plan.compactEvery > 200) return;
    const { completed, closed } = progress?.id === plan.id ? progress : plan;
    if (!Number.isInteger(completed) || completed < 0 || completed > plan.total || typeof closed !== 'boolean') return;
    return { ...plan, completed, closed };
  }
  return undefined;
}

export function position(plan: Plan, completed: number) {
  const n = plan.prompts.length, i = Math.min(completed, plan.total - 1);
  return `Cycle ${Math.floor(i / n) + 1}/${plan.total / n} · Prompt ${i % n + 1}/${n}`;
}

function promptRows(prompts: string[]) {
  return prompts.map((text, i) => `${i + 1}. ${text.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').slice(0, 150)}`);
}

export async function composeSequence(ctx: ExtensionContext, limit: number, name: string, prompts: string[], save: () => void) {
  while (true) {
    const rows = promptRows(prompts);
    const choices = [...(prompts.length < limit ? ['Add prompt'] : []), ...rows,
      ...(prompts.length ? ['Continue to options', 'Save and close'] : ['Cancel'])];
    const choice = await ctx.ui.select(`${name} · ${prompts.length}/${limit}${prompts.length ? ' · Saved' : ''}\nSelect a prompt to edit, move or remove it.`, choices);
    if (!choice || choice === 'Cancel' || choice === 'Save and close') return false;
    if (choice === 'Continue to options') return true;
    const add = choice === 'Add prompt';
    const i = add ? prompts.length : rows.indexOf(choice);
    if (i < 0) return;
    const action = add ? 'Edit' : await ctx.ui.select(rows[i], ['Edit', ...(i ? ['Move up'] : []),
      ...(i + 1 < prompts.length ? ['Move down'] : []), ...(prompts.length > 1 ? ['Remove'] : []), 'Back']);
    if (action === 'Remove') prompts.splice(i, 1);
    else if (action === 'Move up' || action === 'Move down') {
      const j = i + (action === 'Move up' ? -1 : 1);
      [prompts[i], prompts[j]] = [prompts[j], prompts[i]];
    } else if (action === 'Edit') {
      const text = await ctx.ui.editor(`Prompt ${i + 1}`, prompts[i] ?? '');
      if (text === undefined) continue;
      if (!eligible(text)) { ctx.ui.notify('Use nonempty text, not a slash command.', 'warning'); continue; }
      prompts[i] = text;
    } else continue;
    save();
  }
}

export async function preview(ctx: ExtensionContext, plan: Plan, action: 'Start' | 'Resume' | 'Restart' | 'Status', completed: number, replacing: boolean) {
  if (!ctx.hasUI || ctx.mode !== 'tui') {
    ctx.ui.notify('Open an interactive chat to review the cycle or use --yes to skip review.', 'warning');
    return false;
  }
  const count = plan.prompts.length;
  const max = Math.floor(MAX_ITERATIONS / count);
  while (true) {
    const cycles = plan.total / count;
    const change = `Number of cycles: ${cycles}`;
    const title = `${count} prompt${count === 1 ? '' : 's'} × ${cycles} cycle${cycles === 1 ? '' : 's'} · ${completed}/${plan.total} completed` +
      (completed < plan.total ? `\n${position(plan, completed)}` : '') +
      (plan.compactEvery ? ` · Compact every ${plan.compactEvery}` : '') + (plan.notify ? ' · Notify' : '') +
      (action === 'Resume' ? '\nCheck the chat. The interrupted prompt can run again.' : '') +
      (replacing ? '\nThis replaces the active run.' : '');
    const rows = promptRows(plan.prompts);
    const exit = action === 'Status' ? 'Close' : 'Cancel';
    const choice = await ctx.ui.select(`${title}\nSelect a prompt to ${action === 'Start' ? 'review or edit' : 'review'} it.${action === 'Start' ? ' Select Start below the prompts to run.' : ''}`,
      [...rows, ...(action === 'Start' ? [change] : []), ...(action === 'Status' ? [] : [action]), exit]);
    if (!choice || choice === exit) return false;
    if (choice === action) return true;
    if (action === 'Start' && choice === change) {
      const value = (await ctx.ui.input(`Number of cycles for this run (1–${max})`, String(cycles)))?.trim();
      if (value === undefined) continue;
      const next = Number(value);
      if (/^\d+$/.test(value) && next >= 1 && next <= max) plan.total = count * next;
      else ctx.ui.notify(`Enter a whole number from 1 to ${max}.`, 'warning');
      continue;
    }
    const index = rows.indexOf(choice);
    if (index < 0) return false;
    const text = await ctx.ui.editor(`Prompt ${index + 1}${action === 'Start' ? ' · Edit for this cycle only' : ' · Changes are not saved'}`, plan.prompts[index]);
    if (action === 'Start' && text !== undefined) {
      if (eligible(text)) plan.prompts[index] = text;
      else ctx.ui.notify('Use nonempty text, not a slash command.', 'warning');
    }
  }
}
