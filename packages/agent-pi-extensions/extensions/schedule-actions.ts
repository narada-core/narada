import { randomUUID } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { localTime, nextTime, stamp, type Timing } from './prompt-schedule.js';
import type { Book, Job } from './scheduler.js';

export const permissions = {
  view: 'Read schedule names, times, status and prompts.',
  create: 'Create paused schedules, including unlimited recurring schedules.',
  enable: 'Start paused schedules from either author. Runs can use tools and cost money.',
  disable: 'Stop future runs and cancel pending runs. Current work continues.',
  edit: 'Replace paused schedules, including prompts and run limits. They stay paused.',
  delete: 'Remove schedules from either author, including active schedules and missed runs.',
};
export type Permission = keyof typeof permissions;
export const keys = Object.keys(permissions) as Permission[];
export const parameters = Type.Object({
  action: Type.Union(['permissions', 'list', 'inspect', 'create', 'enable', 'disable', 'edit', 'delete'].map(a => Type.Literal(a))),
  id: Type.Optional(Type.String({ description: 'Stable schedule ID. Required except for permissions, list and create.' })),
  name: Type.Optional(Type.String({ maxLength: 48 })),
  prompt: Type.Optional(Type.String({ description: 'Plain text for Main, not a slash command.' })),
  at: Type.Optional(Type.String({ description: 'Once at local YYYY-MM-DD HH:MM.' })),
  minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 525600 })),
  cron: Type.Optional(Type.String({ description: 'Five numeric local cron fields.' })),
  runs: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 10000 }), Type.Literal('unlimited')])),
}, { additionalProperties: false });
export type Request = Static<typeof parameters>;

export function audit(book: Book, actor: 'Main' | 'Operator', action: string, job?: Job) {
  const log = book.changes ??= [];
  log.unshift(`${stamp(Date.now())} · ${actor} · ${action}${job ? ` · ${job.name} · ${job.id}` : ''}`);
  if (log.length > 100) log.pop();
}
export function pause(job: Job) {
  job.paused = true; delete job.next; delete job.approved; delete job.retry;
}
export function validateText(name: string, prompt: string) {
  if (!name || name.length > 48 || /[\x00-\x1f\x7f-\x9f]/.test(name)) throw Error('Use a name of 1–48 characters on one line.');
  if (!prompt || prompt.startsWith('/') || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(prompt)) throw Error('Use a plain prompt without slash commands or control characters.');
}
function draft(r: Request, old?: Job): Job {
  const name = r.name?.trim() ?? '', prompt = r.prompt?.trim() ?? '';
  validateText(name, prompt);
  if ([r.at, r.minutes, r.cron].filter(x => x !== undefined).length !== 1) throw Error('Supply exactly one of at, minutes or cron.');
  let timing: Timing;
  if (r.at !== undefined) {
    const at = localTime(r.at.trim());
    if (!at || at <= Date.now() || (r.runs !== undefined && r.runs !== 1)) throw Error('Use a future local time and one run.');
    timing = { kind: 'once', at };
  } else if (r.minutes !== undefined) {
    if (!Number.isInteger(r.minutes) || r.minutes < 1 || r.minutes > 525600) throw Error('Use 1–525600 minutes.');
    timing = { kind: 'interval', minutes: r.minutes };
  } else timing = { kind: 'calendar', cron: r.cron!.trim().replace(/\s+/g, ' ') };
  nextTime(timing, Date.now());
  const runs = timing.kind === 'once' ? 1 : r.runs;
  if (runs !== 'unlimited' && (!runs || !Number.isInteger(runs) || runs < 1 || runs > 10000)) throw Error('Specify runs: 1–10000 or unlimited.');
  return { id: old?.id ?? randomUUID(), creator: old?.creator ?? 'Main', name, prompt, timing, paused: true,
    remaining: runs === 'unlimited' ? undefined : runs };
}

export function manage(book: Book, r: Request, save: () => boolean) {
  const action = r.action;
  const allowed = keys.filter(key => book.permissions?.[key]);
  const info = { allowed, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  if (action === 'permissions') return info;
  const permission = action === 'list' || action === 'inspect' ? 'view' : action;
  if (!allowed.some(k => k === permission)) throw Error(`${permission} permission is off. Only the operator can change it in /scheduler.`);
  const summary = (j: Job) => ({ id: j.id, name: j.name, creator: j.creator, locked: !!j.locked,
    status: j.paused ? 'paused' : j.next || j.retry || j.approved ? 'enabled' : j.missed ? 'review' : 'complete',
    timing: j.timing, remaining: j.remaining ?? 'unlimited', next: j.next ? stamp(j.next) : null,
    missed: j.missed && stamp(j.missed), start: j.start });
  if (action === 'list') return { ...info, schedules: book.jobs.map(summary) };
  let job = book.jobs.find(j => j.id === r.id);
  if (action === 'create') {
    if (r.id !== undefined) throw Error('Omit id for create.');
    job = draft(r);
    book.jobs.push(job);
  } else {
    if (!r.id || !job) throw Error('Supply a valid schedule ID for this chat.');
    if (action === 'inspect') return { ...info, ...summary(job), prompt: job.prompt };
    if (job.locked) throw Error('Only the operator can unlock this schedule.');
    if (action === 'enable') {
      if (!job.paused || job.remaining === 0) throw Error('Only paused schedules with runs left can be enabled.');
      const next = nextTime(job.timing, Date.now());
      if (!next) throw Error('Start time has passed. Edit the paused schedule first.');
      job.next = next; delete job.paused;
    } else if (action === 'disable') {
      if (job.paused || !(job.next || job.approved || job.retry)) throw Error('Schedule is not enabled.');
      pause(job);
    } else if (action === 'edit') {
      if (!job.paused) throw Error('Pause this schedule before editing it.');
      const replacement = draft(r, job);
      book.jobs[book.jobs.indexOf(job)] = replacement;
      job = replacement;
    } else if (action === 'delete') book.jobs.splice(book.jobs.indexOf(job), 1);
    else throw Error('Unknown schedule action.');
  }
  audit(book, 'Main', action, job);
  if (!save()) throw Error('Could not save this change. Reload the scheduler.');
  // A write grant does not grant access to existing prompt text or metadata.
  return { ...info, action, id: job.id, status: action === 'delete' ? 'deleted' : job.paused ? 'paused' : 'enabled',
    next: job.next && action !== 'delete' ? stamp(job.next) : null };
}
