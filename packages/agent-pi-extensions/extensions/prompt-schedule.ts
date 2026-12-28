// Calendar schedules use local civil time. Intervals use elapsed minutes.
export type Timing = { kind: 'once'; at: number } | { kind: 'interval'; minutes: number }
  | { kind: 'calendar'; cron: string };

export function stamp(time: number) {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function localTime(text: string) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(text)) return;
  const time = new Date(text.replace(' ', 'T')).getTime();
  return Number.isFinite(time) && stamp(time) === text ? time : undefined;
}

function field(text: string, min: number, max: number) {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match || (match[1] === '*' && match[2])) throw Error('Invalid cron field');
    const first = match[1] === '*' ? min : Number(match[1]);
    const last = match[2] ? Number(match[2]) : match[1] === '*' || match[3] ? max : first;
    const step = Number(match[3] ?? 1);
    if (first < min || last > max || first > last || step < 1 || !Number.isSafeInteger(step)) throw Error('Invalid cron range');
    for (let i = first; i <= last; i += step) values.add(i);
  }
  return [...values].sort((a, b) => a - b);
}

export function nextTime(timing: Timing, after: number): number | undefined {
  if (timing.kind === 'once') return timing.at > after ? timing.at : undefined;
  if (timing.kind === 'interval') return after + timing.minutes * 60000;
  const parts = timing.cron.split(/\s+/);
  if (parts.length !== 5) throw Error('Use five cron fields');
  const minutes = field(parts[0], 0, 59), hours = field(parts[1], 0, 23);
  const dates = field(parts[2], 1, 31), months = field(parts[3], 1, 12), days = field(parts[4], 0, 7);
  const day = new Date(after);
  day.setHours(12, 0, 0, 0);
  // Eight years covers the longest gap between leap days. Skip nonexistent local times.
  for (let i = 0; i <= 366 * 8; i++, day.setDate(day.getDate() + 1)) {
    if (!months.includes(day.getMonth() + 1)) continue;
    const date = dates.includes(day.getDate()), weekday = days.includes(day.getDay()) || (!day.getDay() && days.includes(7));
    if (parts[2].startsWith('*') || parts[4].startsWith('*') ? !(date && weekday) : !(date || weekday)) continue;
    for (const hour of hours) for (const minute of minutes) {
      const time = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
      if (time.getTime() > after && time.getHours() === hour && time.getMinutes() === minute) return time.getTime();
    }
  }
  throw Error('No matching calendar date');
}

// Advance from the original interval, not from the time Main became idle.
export function advance(timing: Timing, due: number, now: number) {
  if (timing.kind !== 'interval') return nextTime(timing, now);
  const step = timing.minutes * 60000;
  return due + (1 + Math.floor((now - due) / step)) * step;
}
