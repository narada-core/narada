import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { viewText } from './participant-picker.js';
import { sectionMenu, type MenuRow } from './section-menu.js';
import { localTime, nextTime, stamp, type Timing } from './prompt-schedule.js';
import type { Book, Job } from './scheduler.js';
import { randomUUID } from 'node:crypto';
import { audit, keys, pause, permissions, validateText } from './schedule-actions.js';

type UI = ExtensionContext['ui'];
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const warning = 'Main can use tools. Each run can cost money. Only this open chat can run the prompt.';
const preview = (prompt: string) => prompt.replace(/\s+/g, ' ').slice(0, 90);
function describe(t: Timing) {
  if (t.kind === 'once') return `Once · ${stamp(t.at)}`;
  if (t.kind === 'interval') return t.minutes % 60 ? `Every ${t.minutes} min` : `Every ${t.minutes / 60} h`;
  const [m, h, d, month, day] = t.cron.split(' ');
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && month === '*') {
    const time = `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
    if (d === '*' && day === '*') return `Daily · ${time}`;
    if (d === '*' && /^\d$/.test(day)) return `${weekdays[Number(day) % 7]} · ${time}`;
    if (day === '*' && /^\d+$/.test(d)) return `Monthly · Day ${d} · ${time}`;
  }
  return `Cron · ${t.cron}`;
}
function state(j: Job) {
  if (j.locked) return 'Paused · Locked';
  if (j.retry) return 'Retry pending';
  if (j.start === 'sending') return 'Starting';
  if (j.start === 'running') return 'Running';
  if (j.start === 'failed' || j.start === 'unconfirmed') {
    const status = j.start === 'failed' ? 'Failed to start' : 'Start unconfirmed';
    return status + (j.paused ? ' · Paused' : j.next ? ` · Next ${stamp(j.next)}` : '');
  }
  if (j.paused) return 'Paused';
  if (j.approved || (j.next !== undefined && j.next <= Date.now())) return 'Pending';
  if (j.next !== undefined) return `Next ${stamp(j.next)}`;
  return j.missed ? 'Review' : 'Complete';
}
function detail(j: Job) {
  return `${j.name} · ${describe(j.timing)} · ${j.remaining ?? 'Unlimited'} runs left\n${state(j)} · ${zone}\nCreated by ${j.creator} · ${j.id}` +
    (j.missed ? `\nMissed since ${stamp(j.missed)}${j.approved ? ' · Approved' : ''}` : '') +
    (j.start === 'unconfirmed' ? '\nCheck the chat first. Sending this prompt again can duplicate work.' : '') + `\n${preview(j.prompt)}`;
}
async function integer(ui: UI, label: string, max: number) {
  for (;;) {
    const value = await ui.input(`${label} (1–${max})`);
    if (value === undefined) return;
    if (/^\d+$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= max) return Number(value);
    ui.notify(`Enter an integer from 1 to ${max}.`, 'error');
  }
}
async function timing(ui: UI): Promise<Timing | undefined> {
  const kind = await ui.select(`When should Main run? · ${zone}`, ['Once', 'Every N minutes', 'Every N hours', 'Daily', 'Weekly', 'Monthly', 'Custom cron', 'Back']);
  if (!kind || kind === 'Back') return;
  if (kind.startsWith('Every')) {
    const hours = kind.endsWith('hours');
    const n = await integer(ui, hours ? 'Hours' : 'Minutes', hours ? 8760 : 525600);
    return n ? { kind: 'interval', minutes: n * (hours ? 60 : 1) } : undefined;
  }
  if (kind === 'Once') {
    for (;;) {
      const text = await ui.input(`Local date and time · ${zone} · YYYY-MM-DD HH:MM`, stamp(Date.now() + 3600000));
      if (text === undefined) return;
      const at = localTime(text.trim());
      if (at && at > Date.now()) return { kind: 'once', at };
      ui.notify('Enter a valid future date and time.', 'error');
    }
  }
  if (kind === 'Custom cron') {
    for (;;) {
      const text = await ui.input('Minute · Hour · Day · Month · Weekday (0 or 7 = Sunday)', '0 9 * * 1-5');
      if (text === undefined) return;
      const value: Timing = { kind: 'calendar', cron: text.trim().replace(/\s+/g, ' ') };
      try { nextTime(value, Date.now()); return value; }
      catch { ui.notify('Enter five numeric cron fields with a valid date. You can use * , - /', 'error'); }
    }
  }
  let date = '*', day = '*';
  if (kind === 'Weekly') {
    const choice = await ui.select('Day of the week', [...weekdays, 'Back']);
    if (!choice || choice === 'Back') return;
    day = String(weekdays.indexOf(choice));
  } else if (kind === 'Monthly') {
    const n = await integer(ui, 'Day of month · Skip months without this day', 31);
    if (!n) return;
    date = String(n);
  }
  for (;;) {
    const time = await ui.input(`Local time · ${zone} · HH:MM`, '09:00');
    if (time === undefined) return;
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(time.trim())) {
      const [hour, minute] = time.trim().split(':').map(Number);
      return { kind: 'calendar', cron: `${minute} ${hour} ${date} * ${day}` };
    }
    ui.notify('Enter a time from 00:00 to 23:59.', 'error');
  }
}
async function draft(ui: UI, old?: Job): Promise<Job | undefined> {
  const input = await ui.input('Schedule name · Up to 48 characters', old?.name);
  const name = input === undefined ? undefined : input.trim() || old?.name;
  if (!name) return;
  const prompt = (await ui.editor('Prompt for Main · Plain text only', old?.prompt))?.trim();
  if (!prompt) return;
  try { validateText(name, prompt); } catch (error) { ui.notify(String(error), 'error'); return; }
  const t = await timing(ui);
  if (!t) return;
  let remaining: number | undefined = 1;
  if (t.kind !== 'once') {
    const choice = await ui.select(`Run limit · ${describe(t)}`, ['Set number of runs', 'Until paused', 'Back']);
    if (!choice || choice === 'Back') return;
    remaining = choice === 'Until paused' ? undefined : await integer(ui, 'Number of runs', 10000);
    if (choice !== 'Until paused' && !remaining) return;
  }
  const job: Job = { id: old?.id ?? randomUUID(), creator: old?.creator ?? 'Operator', name, prompt, timing: t, remaining, next: nextTime(t, Date.now()) };
  if (!job.next || !await ui.confirm(old ? 'Replace and enable this schedule?' : 'Enable this schedule?',
    `${detail(job)}\n${old ? 'This resets the run limit and clears pending and missed runs.\n' : ''}${warning}`)) return;
  if (job.next! <= Date.now()) { ui.notify('The start time has passed. Select a new time.', 'warning'); return; }
  return job;
}

export async function schedulerMenu(ui: UI, book: Book, valid: () => boolean, save: () => boolean) {
  const jobs = book.jobs;
  while (valid()) {
    const missed = jobs.filter(j => j.missed && !j.approved);
    const schedules = jobs.map((j, i): MenuRow => {
      const label = `${i + 1}. ${j.name}`;
      const detail = `${state(j)}${missed.includes(j) ? ' · Missed' : ''} · ${describe(j.timing)}`;
      const status = missed.includes(j) || j.start === 'failed' || j.start === 'unconfirmed' ? 'attention'
        : j.paused || j.locked ? 'paused' : j.next || j.approved || j.retry || j.start ? 'active' : 'complete';
      return { section: 'Scheduled prompts', label, detail, status, value: `${label} · ${detail}` };
    });
    const labels = schedules.map(row => row.value!);
    const review = `Review missed runs (${missed.length})`;
    const selected = await sectionMenu(ui, `Scheduler · This chat · ${zone}\n${jobs.filter(j => !j.paused && (j.next || j.approved || j.retry)).length} active · ${jobs.filter(j => j.paused).length} paused · ${missed.length} missed`,
      [{ label: 'Add scheduled prompt' }, ...(missed.length ? [{ label: review, status: 'attention' as const }] : []), ...schedules,
        ...['Execution history', 'Main model permissions', 'Change history'].map(label => ({ label, section: 'Management' })),
        { label: 'How it works', section: '' }, { label: 'Close', section: '' }]);
    if (!selected || selected === 'Close' || !valid()) return;
    if (selected === 'Main model permissions') {
      while (valid()) {
        const choices = keys.map(key => `${key[0].toUpperCase()}${key.slice(1)} schedules: ${book.permissions?.[key] ? 'On' : 'Off'}`);
        const choice = await ui.select('Main model permissions · This chat · Both authors', [...choices, 'Reset permissions', 'Back']);
        if (!choice || choice === 'Back' || !valid()) break;
        if (choice === 'Reset permissions') {
          book.permissions = {};
          audit(book, 'Operator', 'Reset permissions');
        } else {
          const key = keys[choices.indexOf(choice)];
          const enabled = !book.permissions?.[key];
          if (enabled && !await ui.confirm(`Allow Main to ${key} schedules?`, `${permissions[key]}\n${warning}`)) continue;
          if (!valid()) return;
          (book.permissions ??= {})[key] = enabled;
          audit(book, 'Operator', `${key} permission ${enabled ? 'on' : 'off'}`);
        }
        if (!save()) return;
      }
      continue;
    }
    if (selected === 'Change history') {
      await viewText(ui, 'Scheduler · Last 100 changes', book.changes?.join('\n') || 'No changes recorded.'); continue;
    }
    if (selected === 'Add scheduled prompt') {
      const job = await draft(ui);
      if (job && valid()) { jobs.push(job); audit(book, 'Operator', 'Create and enable', job); if (save()) ui.notify(`${job.name} · ${state(job)}`, 'info'); }
      continue;
    }
    if (selected === 'Execution history') {
      await viewText(ui, 'Scheduler · Last 100 dispatch attempts', book.history.join('\n') || 'No attempts in this chat.'); continue;
    }
    if (selected === 'How it works') {
      await viewText(ui, 'Scheduler · This chat', `${warning}\n\nClose this menu to allow dispatch. Main waits for an empty editor and an idle chat. Multiple due times become one prompt per schedule. On reopen, review missed runs. Future runs continue.\n\nTimes use ${zone}. Run limits count dispatch attempts, not successful replies.`); continue;
    }
    let job = jobs[labels.indexOf(selected)];
    if (selected === review) {
      const options = missed.map(j => labels[jobs.indexOf(j)]);
      const choice = await ui.select('Missed runs · Choose a schedule', [...options, 'Back']);
      if (!choice || choice === 'Back') continue;
      job = missed[options.indexOf(choice)];
    }
    while (job && valid()) {
      const action = await ui.select(detail(job), ['View prompt',
        ...(job.retry ? ['Cancel retry'] : job.start === 'failed' && !job.paused && !job.approved ? ['Retry failed start'] : []),
        ...(job.missed ? [...(!job.paused && !job.approved && !job.retry ? ['Run missed prompt once'] : []), 'Dismiss missed runs'] : []),
        ...(job.locked ? ['Unlock'] : [...(job.paused ? ['Resume', 'Lock'] : job.next || job.approved || job.retry ? ['Pause', 'Pause and lock'] : []), 'Edit schedule']), 'Delete schedule', 'Back']);
      if (!action || action === 'Back' || !valid()) break;
      if (action === 'View prompt') { await viewText(ui, job.name, job.prompt); continue; }
      if (action === 'Retry failed start') {
        if (!await ui.confirm(`Retry ${job.name} once?`, `${preview(job.prompt)}\nThis will not use another scheduled run. ${warning}`)) continue;
        job.retry = true;
      } else if (action === 'Cancel retry') {
        delete job.retry;
      } else if (action === 'Edit schedule') {
        const replacement = await draft(ui, job);
        if (!replacement || !valid()) continue;
        jobs[jobs.indexOf(job)] = replacement;
      } else if (action === 'Delete schedule') {
        if (!await ui.confirm(`Delete ${job.name}?`, 'This removes all pending and missed runs for this schedule.')) continue;
        jobs.splice(jobs.indexOf(job), 1);
      } else if (action === 'Pause' || action === 'Pause and lock' || action === 'Lock') {
        pause(job);
        if (action !== 'Pause') job.locked = true;
      } else if (action === 'Unlock') {
        delete job.locked;
      } else if (action === 'Resume') {
        if (!await ui.confirm(`Resume ${job.name}?`, warning)) continue;
        job.next = nextTime(job.timing, Date.now()); delete job.paused;
        if (!job.next && job.timing.kind === 'once') job.missed = job.timing.at;
      } else if (action === 'Run missed prompt once') {
        if (!await ui.confirm('Queue one run when Main is idle?', `${detail(job)}\n${warning}`)) continue;
        job.approved = true;
      } else if (action === 'Dismiss missed runs') {
        delete job.missed; delete job.approved;
      }
      audit(book, 'Operator', action, job);
      if (save()) ui.notify(`${job.name} · ${action} saved.`, 'info');
      break;
    }
  }
}
