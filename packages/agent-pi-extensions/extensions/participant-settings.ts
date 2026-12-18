import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

const conversation = 'Conversation', context = 'Context and caching', resources = 'Resource limits';
const toggle = ['off', 'on'];
type Field = { group: string; label: string; initial: string | number; global?: boolean;
  choices?: string[]; min?: number; max?: number; description?: string; warning?: string };
const fields = {
  trigger: { group: conversation, label: 'Start Main after publication', initial: 'off', choices: toggle,
    warning: 'Published participant text can start a paid Main turn with access to Main tools. Direct addresses still select only the participant.' },
  followUps: { group: conversation, label: 'Main follow-ups per exchange', initial: 1, global: true, min: 1, max: 6 },
  runs: { group: conversation, label: 'Side turns (0 = automatic)', initial: 0, global: true, min: 0, max: 32 },
  priority: { group: conversation, label: 'Scheduling priority', initial: 'least recently served', global: true, choices: ['least recently served', 'list order'] },
  direct: { group: conversation, label: 'Direct addressing', initial: 'on', choices: toggle },
  addresses: { group: conversation, label: 'Address recognition', initial: 'names and @slots', global: true, choices: ['names and @slots', '@ only', '@slots only'] },
  instructions: { group: conversation, label: 'Additional instructions (public only)', initial: '', max: 4000 },
  format: { group: conversation, label: 'Public response format', initial: 'structured', choices: ['structured', 'plain text'],
    warning: 'In plain text mode, any nonempty text reply is a proposal. Publication permissions still apply.' },
  invalid: { group: conversation, label: 'Invalid response', initial: 'discard', choices: ['discard', 'retry once'] },
  drafts: { group: conversation, label: 'Pending drafts', initial: 1, min: 1, max: 10 },
  evidence: { group: context, label: 'Share tool results', initial: 'off', choices: [...toggle, 'on demand'],
    description: 'On: Send results automatically.\nOn demand: Send current results only if the participant asks. This can add one paid request per turn.\nOff: Share only available previews.\nParticipants can remember shared data and quote it later. Changing the sharing mode clears affected sessions.\nNo setting permits file reads or command execution.',
    warning: 'Send command output, paths and edit diffs to the provider. This can reveal secrets hidden by previews. Session defaults also apply to future participants. Replies can quote the results.' },
  cache: { group: context, label: 'Cache retention', initial: 'provider default', choices: ['provider default', 'none', 'short', 'long'],
    description: 'Applies to public requests, including file reads. The provider determines the cache duration. Private requests use none.' },
  compactWithMain: { group: 'Compaction', label: 'Compact on /compact', initial: 'off', choices: toggle,
    description: 'After Main completes manual compaction, compact this participant’s public and private sessions separately. This can incur provider charges.' },
  compactThreshold: { group: 'Compaction', label: 'Compact on threshold', initial: 90, min: 1, max: 100,
    description: 'Enter a percentage of the model context window. Pi checks each session separately. Overflow recovery remains active.' },
  thinking: { group: 'Model settings', label: 'Thinking level', initial: 'provider default', choices: ['provider default', 'low', 'medium', 'high'] },
  output: { group: resources, label: 'Output tokens per call', initial: 1500, min: 1, max: 131072 },
  timeout: { group: resources, label: 'Public timeout (seconds)', initial: 30, min: 1, max: 600 },
  privateTimeout: { group: resources, label: 'Private timeout (seconds)', initial: 60, min: 1, max: 600 },
  reads: { group: resources, label: 'File reads per request', initial: 1, min: 0, max: 8 },
  lines: { group: resources, label: 'Lines per file read', initial: 2000, min: 1, max: 2000 },
  paint: { group: resources, label: 'Render wait (ms)', initial: 150, global: true, min: 0, max: 2000 },
  members: { group: resources, label: 'Maximum participants', initial: 10, global: true, min: 1, max: 10 },
  nameLength: { group: resources, label: 'Maximum nickname length', initial: 32, global: true, min: 1, max: 32 },
} satisfies Record<string, Field>;

type Key = keyof typeof fields;
export type Settings = { [K in Key]: (typeof fields)[K]['initial'] extends number ? number : string };
export type Overrides = Partial<Settings>;
const keys = Object.keys(fields) as Key[];
const builtIn = Object.fromEntries(keys.map(k => [k, fields[k].initial])) as Settings;
export function effective(defaults: Overrides, override: Overrides = {}): Settings {
  return { ...builtIn, ...defaults, ...override };
}
type Model = ReturnType<ExtensionContext['modelRegistry']['getAvailable']>[number];
export function modelLimits(model: Model) {
  const codex = model.api === 'openai-codex-responses';
  const responses = codex || model.api === 'openai-responses';
  const supportsOutput = !(responses && model.compat && 'supportsMaxOutputTokens' in model.compat && model.compat.supportsMaxOutputTokens === false);
  const minimum = responses ? 16 : 1;
  const maximum = model.maxTokens || 131072;
  return {
    codex, supportsOutput, minimum, maximum,
    thinking: !!model.reasoning && model.api.startsWith('openai-'),
    output: (requested: number) => Math.max(minimum, Math.min(requested, maximum)),
    cache: (requested: string) => codex && requested !== 'none' ? 'provider default' : requested,
  };
}
function check(key: Key, value: unknown) {
  const f: Field = fields[key];
  const valid = typeof f.initial === 'number'
    ? typeof value === 'number' && Number.isSafeInteger(value) && value >= f.min! && value <= f.max!
    : typeof value === 'string' && (f.choices ? f.choices.includes(value) : value.length <= f.max! && !/\p{Cc}/u.test(value));
  if (!valid) throw Error(`Invalid ${f.label}. ${f.choices?.join(', ') ?? `${f.min ?? 0}–${f.max}`}`);
}

// Session defaults live outside the conversation. Do not trust settings from imported messages.
export function sessionDefaults(dir: string, session: string) {
  const path = join(dir, createHash('sha256').update(session).digest('hex') + '.settings.json');
  let values: Overrides = {};
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    for (const k of keys) if (Object.hasOwn(data, k)) {
      check(k, data[k]);
      Object.assign(values, { [k]: data[k] });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('Cannot load participant settings. Check the session settings file.');
  }
  return {
    get values() { return values; },
    save(next: Overrides) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
        renameSync(temp, path);
        values = next;
      } finally { rmSync(temp, { force: true }); }
    },
  };
}
export type Defaults = ReturnType<typeof sessionDefaults>;

const restrictions = [
  'Private: separate conversation memory per participant. No cache retention requested.',
  'Tools: publish, silent and operator-authorized read only. Reload keeps file access. Removal and disconnect revoke it.',
  'All proposals go through publication policy. A Main follow-up cannot start a participant exchange.',
  'Direct addresses do not start Main. Busy Main does not receive automatic triggers.',
  'Public history: local plaintext SQLite. Session defaults: local plaintext JSON.',
  'Public requests contain only new messages. No catch-up after a pause or reconnect.',
  'Output is capped by the model maximum. Thinking levels require an OpenAI-compatible reasoning model.',
  'Cache retention is a request, not a guarantee.',
];

// A single edit is committed only after the caller rechecks session and connection ownership.
const choiceLabel = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export async function editSettings(ui: ExtensionContext['ui'], defaults: Overrides, override?: Overrides, page: { group?: string; model?: Model; compactNow?: () => Promise<void> } = {}): Promise<Overrides | undefined> {
  const available = keys.filter(k => override ? !(fields[k] as Field).global : fields[k].group !== 'Compaction');
  const groups = [...new Set(available.map(k => fields[k].group))];
  while (true) {
    const group = page.group ?? await ui.select(override ? 'Participant settings' : 'Session defaults', [...groups, 'Restrictions', 'Reset settings', 'Back']);
    if (!group || group === 'Back') return;
    if (group === 'Restrictions') { await ui.select(restrictions.join('\n'), ['Back']); continue; }
    if (group === 'Reset settings') break;
    page.group = group;
    const items = available.filter(k => fields[k].group === group);
    const local = override ?? defaults, values = effective(defaults, override);
    const limits = page.model && modelLimits(page.model);
    const labels = items.map(k => {
      const source = Object.hasOwn(local, k) ? (override ? 'Override' : 'Session') : (override ? 'Inherited' : 'Built-in');
      const value = k === 'compactThreshold' ? `${values[k]}%` : (fields[k] as Field).choices
        ? choiceLabel(String(values[k])) : String(values[k] === '' ? 'None' : values[k]);
      let note = '';
      if (limits) {
        if (k === 'thinking' && !limits.thinking) note = ' · No model override';
        if (k === 'output' && !limits.supportsOutput) note = ' · Provider ignores this limit';
        else if (k === 'output' && limits.output(values.output) !== values.output) note = ` · Effective: ${limits.output(values.output)}`;
        if (k === 'cache' && limits.codex) note = ` · Codex: ${limits.cache(values.cache)}`;
      }
      return `${fields[k].label}: ${value.length > 60 ? value.slice(0, 57) + '...' : value} [${source}]${note}`;
    });
    const manual = group === 'Compaction' && page.compactNow;
    const choice = await ui.select(group, [...(manual ? ['Compact now'] : []), ...labels, 'Back']);
    if (choice === 'Compact now' && manual) { await manual(); continue; }
    if (!choice || choice === 'Back') { delete page.group; continue; }
    const next = await editField(ui, items[labels.indexOf(choice)], defaults, override, limits);
    if (next) return next;
  }
  const values = effective(defaults, override), inherited = effective(defaults);
  const changes = override ? keys.flatMap(k => {
    const f: Field = fields[k];
    return f.warning && inherited[k] !== values[k] && inherited[k] !== f.initial ? [f.warning] : [];
  }) : [];
  const message = override ? 'Inherit session defaults. This does not reset delivery or context rules.'
    : 'Restore built-in session defaults. Participant overrides remain.';
  return await ui.confirm('Reset settings?', [message, ...changes].join('\n')) ? {} : undefined;
}

async function editField(ui: ExtensionContext['ui'], key: Key, defaults: Overrides, override?: Overrides, limits?: ReturnType<typeof modelLimits>) {
  const field: Field = fields[key], local = override ?? defaults, values = effective(defaults, override);
  const reset = override ? 'Inherit default' : 'Use built-in value';
  const title = key === 'instructions' && values.instructions ? `${field.label}\n${values.instructions}`
    : [field.label, field.description].filter(Boolean).join('\n');
  const unsupported = limits && ((key === 'thinking' && !limits.thinking) || (key === 'output' && !limits.supportsOutput));
  const codexCache = key === 'cache' && limits?.codex;
  const choices = unsupported ? [] : codexCache ? ['provider default', 'none'] : field.choices ?? ['Edit'];
  const hint = unsupported ? 'This model does not support this override.' : codexCache ? 'Codex uses the same cache key policy for short, long and provider default.' : '';
  const labels = choices.map(choiceLabel);
  const selected = await ui.select([title, hint].filter(Boolean).join('\n'), [...labels, reset, 'Back']);
  if (!selected || selected === 'Back') return;
  const next = { ...local };
  if (selected === reset) delete next[key];
  else {
    const min = key === 'output' && limits ? limits.minimum : field.min ?? 0;
    const max = key === 'output' && limits ? Math.min(field.max!, limits.maximum) : field.max;
    const text = selected === 'Edit' ? await ui.input(`${field.label} (${min}–${max})`, String(values[key])) : choices[labels.indexOf(selected)];
    if (text === undefined || !text.trim()) return;
    const value = typeof field.initial === 'number' ? (/^\d+$/.test(text.trim()) ? Number(text) : NaN) : text.trim();
    if (typeof value === 'number' && (value < min || value > max!)) {
      ui.notify(`Invalid ${field.label}. ${min}–${max}`, 'error');
      return;
    }
    try { check(key, value); }
    catch (err) { ui.notify((err as Error).message, 'error'); return; }
    Object.assign(next, { [key]: value });
  }
  const updated = override ? effective(defaults, next) : effective(next);
  if (field.warning && updated[key] !== values[key] && updated[key] !== field.initial && !await ui.confirm(field.label, field.warning)) return;
  return next;
}
