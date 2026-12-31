import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { confirmOption, pickOption, viewText, type OptionCursor } from './participant-picker.js';

const conversation = 'Conversation', context = 'Context and caching', resources = 'Resource limits';
const toggle = ['off', 'on'];
type Field = { group: string; label: string; initial: string | number; global?: boolean;
  choices?: string[]; min?: number; max?: number; caption?: string; description?: string; warning?: string };
export const autoReplyWarning = 'Posts can start a paid Main turn or steer a running turn. Each participant must enable unsolicited replies separately. A direct address can allow one reply. Additional rounds can incur charges.';
export const fields = {
  statusVisibility: { group: conversation, label: 'Participant status', initial: 'connected', global: true, choices: ['connected', 'activity or failure'], caption: 'Show status while connected or only during work and after a failure.' },
  diagnosticDays: { group: resources, label: 'Diagnostic history (days)', initial: 30, global: true, min: 1, max: 3650 },
  diagnosticMB: { group: resources, label: 'Diagnostic storage (MB)', initial: 100, global: true, min: 1, max: 1000 },
  trigger: { group: conversation, label: 'Main auto-reply', initial: 'off', choices: toggle,
    caption: 'Allow more side rounds after Main replies. Off does not block posts.', warning: autoReplyWarning },
  followUps: { group: conversation, label: 'Auto-reply limit per exchange', initial: 1, global: true, min: 1, max: 9999,
    caption: 'Limit side rounds, not the number of posts or Main calls.',
    description: 'Automatic calls count even after silence. At the limit, Pi blocks direct questions. Main handles other inputs alone. Each additional automatic speaker adds one such turn.' },
  replyTiming: { group: conversation, label: 'Main reply timing', initial: 'round complete', global: true,
    choices: ['round complete', 'first publication'],
    caption: 'Wait for all scheduled turns or reply to the first eligible post.' },
  execution: { group: conversation, label: 'Participant execution', initial: 'sequential', global: true,
    choices: ['sequential', 'parallel'], caption: 'Run one at a time or start together.',
    description: 'In Parallel mode, each participant can answer Main without waiting for other participants to finish the previous round. Each participant processes its own turns in order. The side-turn limit still applies. In both modes, a participant with a blocked or excluded peer source does not receive unverified extension input directly. Main can still quote it.' },
  runs: { group: conversation, label: 'Side turns', initial: 0, global: true, min: 0, max: 32,
    caption: 'Participant turns per round. Use 0 for automatic.' },
  priority: { group: conversation, label: 'Scheduling priority', initial: 'least recently served', global: true, choices: ['least recently served', 'list order'],
    caption: 'Selects which participant goes first.' },
  direct: { group: conversation, label: 'Direct addressing', initial: 'on', choices: toggle,
    caption: 'Address one participant at the start of a new exchange.' },
  addresses: { group: conversation, label: 'Address recognition', initial: 'names and @slots', global: true, choices: ['names and @slots', '@ only', '@slots only'],
    caption: 'Sets which forms work: Luna, @Luna or @A.' },
  peerAddress: { group: conversation, label: 'Explicit peer addressing overrides auto-reply', initial: 'on', choices: toggle,
    caption: 'Allow a direct peer request to enable one reply. Other limits still apply.' },
  peerBlocking: { group: conversation, label: 'Peer exchanges block conversation progress', initial: 'off', choices: toggle,
    caption: 'Wait for this recipient before the next automated prompt.' },
  peerVisibility: { group: conversation, label: 'Peer messages in Main', initial: 'hidden', choices: ['hidden', 'context only', 'start Main'],
    caption: 'The more restrictive setting of the sender and recipient applies.',
    warning: 'Visible peer messages can expose text to Main. A new Main turn can incur charges.' },
  audience: { group: conversation, label: 'Default recipients', initial: 'Main and peers', choices: ['Main and peers', 'Main only', 'peers only'],
    caption: 'Use these recipients when the sender does not specify one.' },
  instructions: { group: conversation, label: 'Instructions (public only)', initial: '', max: 4000,
    caption: 'Guide public replies without changing private chats.' },
  format: { group: conversation, label: 'Public response format', initial: 'structured', choices: ['structured', 'plain text'],
    caption: 'Use tool calls or plain text for replies.',
    warning: 'In plain text mode, any nonempty text reply is a proposal. Publication permissions still apply.' },
  requireResponse: { group: conversation, label: 'Require response', initial: 'off', choices: toggle,
    caption: 'Require a public proposal on each scheduled turn. Publication permissions still apply.' },
  invalid: { group: conversation, label: 'Invalid response', initial: 'discard', choices: ['discard', 'retry once'],
    caption: 'Discard a reply in the wrong format or try again.' },
  drafts: { group: conversation, label: 'Pending drafts', initial: 1, min: 1, max: 10,
    caption: 'Drafts each participant can hold for review.' },
  evidence: { group: context, label: 'Share tool results', initial: 'off', choices: [...toggle, 'on demand'],
    description: 'On: Send results automatically.\nOn demand: Send current results only if the participant asks. This can add one paid request per turn.\nOff: Share only available previews.\nParticipants can remember shared data and quote it later. Changing the sharing mode clears affected sessions.\nNo setting permits file reads or command execution.',
    warning: 'Send command output, paths and edit diffs to the provider. This can reveal secrets hidden by previews. Session defaults also apply to future participants. Replies can quote the results.' },
  cache: { group: context, label: 'Cache retention', initial: 'provider default', choices: ['provider default', 'none', 'short', 'long'],
    description: 'Applies to public requests, including file reads. The provider determines the cache duration. Private requests use none.' },
  compactWithMain: { group: 'Compaction', label: 'Compact on /compact', initial: 'off', choices: toggle,
    description: 'After Main completes manual compaction, compact this participant’s public and private sessions separately. This can incur provider charges.' },
  compactThreshold: { group: 'Compaction', label: 'Compact on threshold', initial: 35, min: 1, max: 100,
    description: 'Enter a percentage of the model context window. Pi checks each session separately. Overflow recovery remains active.' },
  thinking: { group: 'Model settings', label: 'Thinking level', initial: 'provider default', choices: ['provider default', 'low', 'medium', 'high'] },
  output: { group: resources, label: 'Output tokens per call', initial: 4000, min: 1, max: 131072,
    description: 'Combined limit unless you add a reasoning budget. With a budget, this is the target for replies and generated tool calls.' },
  reasoningBudget: { group: resources, label: 'Reasoning tokens per call', initial: 0, min: 0, max: 131072,
    description: '0 keeps the existing combined limit and thinking level. For OpenRouter reasoning models, a positive value adds tokens to the limit and replaces the thinking level. The provider can adjust the split. This can increase cost.' },
  timeout: { group: resources, label: 'Public timeout (seconds)', initial: 600, min: 1, max: 600 },
  compactionTimeout: { group: 'Compaction', label: 'Automatic compaction inactivity (seconds)', initial: 600, min: 1, max: 600 },
  privateTimeout: { group: resources, label: 'Private timeout (seconds)', initial: 120, min: 1, max: 600 },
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
  const split = model.provider === 'openrouter' && model.api === 'openai-completions' && !!model.reasoning;
  return {
    codex, supportsOutput, minimum, maximum, split,
    budget(settings: Settings) {
      const output = Math.max(minimum, Math.min(settings.output, maximum));
      const reasoning = split ? Math.min(settings.reasoningBudget, Math.max(0, maximum - output)) : 0;
      return { output, reasoning, total: output + reasoning };
    },
    thinking: !!model.reasoning && model.api.startsWith('openai-'),
    output: (requested: number) => Math.max(minimum, Math.min(requested, maximum)),
    cache: (requested: string) => codex && requested !== 'none' ? 'provider default' : requested,
  };
}
function check(key: Key, value: unknown) {
  if (key === 'instructions') {
    if (typeof value !== 'string') throw Error('Instructions must be text.');
    if (value.length > fields.instructions.max) throw Error('Instructions cannot exceed 4,000 characters.');
    if (/\p{Cc}/u.test(value.replace(/\n/g, ''))) throw Error('Remove control characters. Only line breaks are allowed.');
    return;
  }
  const f: Field = fields[key];
  const valid = typeof f.initial === 'number'
    ? typeof value === 'number' && Number.isSafeInteger(value) && value >= f.min! && value <= f.max!
    : typeof value === 'string' && (f.choices ? f.choices.includes(value) : value.length <= f.max! && !/\p{Cc}/u.test(value));
  if (!valid) throw Error(`Invalid ${f.label}. ${f.choices?.join(', ') ?? `${f.min ?? 0}–${f.max}`}`);
}

export function saveParticipantConfig(dir: string, path: string, data: unknown) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flush: true });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function validateOverrides(data: Overrides) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid participant overrides.');
  for (const k of Object.keys(data) as Key[]) {
    if (!keys.includes(k)) throw Error('Unknown participant setting.');
    check(k, data[k]);
  }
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
      saveParticipantConfig(dir, path, next);
      values = next;
    },
  };
}
export type Defaults = ReturnType<typeof sessionDefaults>;

const restrictions = [
  'Private: separate conversation memory per participant. No cache retention requested.',
  'Tools: publish, silent and operator-authorized read only. Reload keeps file access. Removal and disconnect revoke it.',
  'Publication rules apply to each post. The shared limit bounds extra side rounds only.',
  'The same round limit applies to typed messages and posts. Automatic calls count even after silence.',
  'Public history: local plaintext SQLite. Session defaults: local plaintext JSON.',
  'Public requests contain only new messages. No catch-up after a pause or reconnect.',
  'Output is capped by the model maximum. Thinking levels require an OpenAI-compatible reasoning model.',
  'Cache retention is a request, not a guarantee.',
];

export function instructionState(override?: Overrides, defaults?: Overrides) {
  if (override && override.instructions === undefined) return 'Inherited';
  return (override ?? defaults)?.instructions ? 'Custom' : 'None';
}

export async function editInstructionText(ui: ExtensionContext['ui'], name: string, text: string) {
  const title = `${name}: Public instructions (4,000 characters maximum)`;
  let draft = text;
  while (true) {
    const input = await ui.editor(title, draft);
    if (input === undefined) return;
    draft = input.replace(/\r\n?/g, '\n');
    if (draft === text) return;
    if (!draft.trim()) {
      ui.notify('No change. Use Clear to remove instructions.', 'info');
      return;
    }
    try { check('instructions', draft); }
    catch (error) { ui.notify((error as Error).message, 'error'); continue; }
    return draft;
  }
}

// Absence follows future defaults. An explicit empty string suppresses them.
export async function editInstructions(ui: ExtensionContext['ui'], defaults: Overrides, override?: Overrides, name = 'Session defaults') {
  const local = override ?? defaults;
  const text = override?.instructions ?? defaults.instructions ?? '';
  const state = instructionState(override, defaults);
  const title = `${name}: Public instructions (${state})`;
  const long = text.length > 120 || text.split('\n', 4).length > 3;
  const preview = long ? `${text.length} characters` : text || 'No instructions.';
  const clear = override ? 'Clear (ignore the session default)' : 'Clear';
  const choices = ['Edit'];
  if (long) choices.push('View full instructions');
  if (override && state !== 'Inherited') choices.push('Use session default');
  if (state !== 'None') choices.push(clear);
  const cursor = { row: 0 };
  while (true) {
    const action = await pickOption(ui, `${title}\n${preview}`, [...choices, 'Back'], { cursor });
    if (!action || action === 'Back') return;
    if (action === 'View full instructions') { await viewText(ui, title, text); continue; }
    if (action === 'Edit') {
      const instructions = await editInstructionText(ui, name, text);
      if (instructions !== undefined) return { ...local, instructions };
      continue;
    }
    if (action === clear && override) return { ...override, instructions: '' };
    const next = { ...local };
    delete next.instructions;
    return next;
  }
}

// A single edit is committed only after the caller rechecks session and connection ownership.
const choiceLabel = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

const optionValues = (key: Key) => (fields[key] as Field).choices?.join(' ') ?? '';
export function settingPaths(sessionOnly: boolean) {
  // Accept replyTiming in old settings files, but never defer a submission.
  return keys.filter(k => k !== 'replyTiming' && !!(fields[k] as Field).global === sessionOnly)
    .map(key => ({ key, group: fields[key].group, label: fields[key].label, values: optionValues(key) }));
}

export async function editSettings(ui: ExtensionContext['ui'], defaults: Overrides, override?: Overrides, page: { target?: Key | 'Restrictions' | 'Reset settings' | 'Compact now' | { group: string }; group?: string; groupCursor?: OptionCursor; fieldCursor?: OptionCursor; sessionOnly?: boolean; model?: Model; name?: string; fromMenu?: boolean; direct?: boolean; compactNow?: () => Promise<void> } = {}): Promise<Overrides | undefined> {
  const root = page.name ? `Participants › ${page.name}` : page.sessionOnly ? 'Session settings' : 'Session defaults';
  const title = page.name ? `${root} › Settings` : root;
  const available = keys.filter(k => {
    if (k === 'replyTiming') return false;
    if (page.direct) return page.group === 'File limits' ? k === 'reads' || k === 'lines' : fields[k].group === page.group;
    return !!(fields[k] as Field).global === !!page.sessionOnly;
  });
  const target = page.target;
  if (target === 'Compact now') {
    if (page.compactNow && await confirmOption(ui, 'Compact now?', root)) await page.compactNow();
    return;
  }
  if (typeof target === 'string' && target !== 'Restrictions' && target !== 'Reset settings') {
    if (!available.includes(target)) return;
    const key = target;
    return key === 'instructions' ? editInstructions(ui, defaults, override, page.name)
      : editField(ui, key, defaults, `${title} › ${fields[key].group}`, override, page.model && modelLimits(page.model));
  }
  const groups = [...new Set(available.map(k => fields[k].group))];
  while (true) {
    const group = (typeof target === 'object' ? target.group : target) ?? page.group ?? await pickOption(ui, title, [...groups, 'Restrictions', 'Reset settings', 'Back'], {
      cursor: page.groupCursor ??= { row: 0 },
      keywords: groups.map(group => available.filter(k => fields[k].group === group)
        .map(k => `${fields[k].label} ${optionValues(k)}`).join(' ')),
    });
    if (!group || group === 'Back') return;
    if (group === 'Restrictions') {
      await ui.select(restrictions.join('\n'), ['Back']);
      if (target) return;
      continue;
    }
    if (group === 'Reset settings') break;
    page.group = group;
    const path = `${page.direct ? root : title} › ${group}`;
    const items = page.direct ? available : available.filter(k => fields[k].group === group);
    const local = override ?? defaults, values = effective(defaults, override);
    const limits = page.model && modelLimits(page.model);
    const labels = items.map(k => {
      const source = Object.hasOwn(local, k) ? (override ? 'Override' : 'Session') : (override ? 'Inherited' : 'Built-in');
      const { caption } = fields[k] as Field;
      const hint = caption ? ` — ${ui.theme.fg('muted', caption)}` : '';
      if (k === 'instructions') return `${fields[k].label}: ${instructionState(override, defaults)}${hint}`;
      const value = k === 'compactThreshold' ? `${values[k]}%` : (fields[k] as Field).choices
        ? choiceLabel(String(values[k])) : String(values[k] === '' ? 'None' : values[k]);
      let note = '';
      if (limits) {
        if (k === 'thinking' && !limits.thinking) note = ' · No model override';
        if (k === 'thinking' && limits.budget(values).reasoning) note = ' · Reasoning budget takes priority';
        if (k === 'reasoningBudget') note = !limits.split ? ' · Not supported' : ` · Effective: ${limits.budget(values).reasoning}`;
        if (k === 'output' && !limits.supportsOutput) note = ' · Provider ignores this limit';
        else if (k === 'output' && limits.output(values.output) !== values.output) note = ` · Effective: ${limits.output(values.output)}`;
        if (k === 'cache' && limits.codex) note = ` · Codex: ${limits.cache(values.cache)}`;
      }
      return `${fields[k].label}: ${value.length > 60 ? value.slice(0, 57) + '...' : value} [${source}]${note}${hint}`;
    });
    const manual = group === 'Compaction' && page.compactNow;
    const choice = await pickOption(ui, path, [...(manual ? ['Compact now'] : []), ...labels, 'Back'], {
      cursor: page.fieldCursor ??= { row: 0 },
      keywords: [...(manual ? [''] : []), ...items.map(optionValues)],
    });
    if (choice === 'Compact now' && manual) { await manual(); continue; }
    if (!choice || choice === 'Back') {
      if (page.direct || target) return;
      delete page.group;
      delete page.fieldCursor;
      continue;
    }
    const key = items[labels.indexOf(choice)];
    const next = key === 'instructions' ? await editInstructions(ui, defaults, override, page.name)
      : await editField(ui, key, defaults, path, override, limits);
    if (next) return next;
  }
  const values = effective(defaults, override), inherited = effective(defaults);
  const changes = override ? keys.flatMap(k => {
    const f: Field = fields[k];
    return f.warning && inherited[k] !== values[k] && inherited[k] !== f.initial ? [f.warning] : [];
  }) : [];
  const message = override ? 'Inherit session defaults. This does not reset delivery or context rules.'
    : 'Restore built-in session defaults. Participant overrides remain.';
  const scope = page.sessionOnly ? 'Restore built-in session controls. Participant defaults remain.' : message;
  if (!await confirmOption(ui, 'Reset settings?', [title, scope, ...changes].join('\n'))) return;
  const next = { ...(override ?? defaults) };
  for (const key of available) delete next[key];
  return next;
}

export function fieldOptions(key: Exclude<Key, 'instructions'>, limits?: ReturnType<typeof modelLimits>) {
  const field: Field = fields[key];
  const unsupported = limits && ((key === 'reasoningBudget' && !limits.split) || (key === 'thinking' && !limits.thinking) || (key === 'output' && !limits.supportsOutput));
  const codexCache = key === 'cache' && limits?.codex;
  const choices = unsupported ? [] : codexCache ? ['provider default', 'none'] : field.choices ?? ['Edit'];
  const min = key === 'output' && limits ? limits.minimum : field.min ?? 0;
  const max = key === 'output' && limits ? Math.min(field.max!, limits.maximum) : field.max;
  return { choices, min, max, unsupported, codexCache };
}

export async function editField(ui: ExtensionContext['ui'], key: Exclude<Key, 'instructions'>, defaults: Overrides, path: string, override?: Overrides, limits?: ReturnType<typeof modelLimits>) {
  const field: Field = fields[key], local = override ?? defaults, values = effective(defaults, override);
  const reset = override ? 'Inherit default' : 'Use built-in value';
  const title = [field.label, field.description].filter(Boolean).join('\n');
  const { choices, min, max, unsupported, codexCache } = fieldOptions(key, limits);
  const hint = unsupported ? 'This model does not support this override.' : codexCache ? 'Codex uses the same cache key policy for short, long and provider default.' : '';
  const labels = choices.map(choiceLabel);
  const current = !Object.hasOwn(local, key) ? reset : labels[choices.indexOf(String(values[key]))];
  const options = [...labels, reset];
  const marked = `${current} · Current`;
  const menu = current ? [marked, ...options.filter(label => label !== current)] : options;
  const value = `Current: ${values[key]}`;
  const selected = await pickOption(ui, [`${path} › ${title}`, value, hint].filter(Boolean).join('\n'), [...menu, 'Back'], { cursor: { row: 0 } });
  if (!selected || selected === 'Back' || selected === marked) return;
  const next = { ...local };
  if (selected === reset) delete next[key];
  else {
    const text = selected === 'Edit' ? await ui.input(`${path} › ${field.label} (${min}–${max})`, String(values[key])) : choices[labels.indexOf(selected)];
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
  if (field.warning && updated[key] !== values[key] && updated[key] !== field.initial && !await confirmOption(ui, field.label, field.warning)) return;
  return next;
}
