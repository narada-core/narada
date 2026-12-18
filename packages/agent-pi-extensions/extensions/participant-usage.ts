import { createHash, randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext, UsageRecord } from '@earendil-works/pi-coding-agent';
import type { Choice, Completion } from './participant-files.js';
import { addCounts, emptyCounts, measured, number, tokenText, totalTokens, turnDisplay, type Counts } from './token-usage.js';

const displayType = 'narada:participant-turn-v2';
const missingType = 'narada:participant-usage-missing';
type Source = { id: string; actor: string; capacity: number };
export type Row = { label: string; counts: Counts; incomplete: boolean; last: string };
type Rows = Map<string, Row>;
export function newRow(label: string): Row {
  return { label, counts: emptyCounts(), incomplete: false, last: 'unknown' };
}
export function include(row: Row, usage: unknown) {
  if (measured(usage)) addCounts(row.counts, usage);
  else row.incomplete = true;
}
function context(tokens?: number | null, capacity?: number) {
  return tokens && capacity && capacity > 0 ? `${number(tokens)}/${number(capacity)} (${(100 * tokens / capacity).toFixed(1)}%)` : 'unknown';
}
function add(rows: Rows, source: Source, model: string, usage: unknown) {
  const label = `[${source.actor}] ${model.replace(/[^ -~]/g, '?')}`;
  const row = rows.get(source.id) ?? newRow(label);
  row.label = label;
  include(row, usage);
  row.last = context(measured(usage) ? totalTokens(usage) : undefined, source.capacity);
  rows.set(source.id, row);
}
function summary(row: Row, detailed: boolean) {
  const u = row.counts, total = totalTokens(u);
  if (!total) return 'Tokens: unknown';
  const prompt = total - u.output;
  const rate = prompt ? `${(100 * u.cacheRead / prompt).toFixed(1)}%` : 'n/a';
  const stats = detailed ? ` · ${number(u.cacheWrite)} written · Cache hit: ${rate} · Total: ${number(total)}` : '';
  return tokenText(u) + stats + (row.incomplete ? ' (partial)' : '');
}
function report(rows: Rows, main?: Row, detailed = false) {
  const lines: string[] = [], total = newRow(main ? 'Main + participants' : 'Participants');
  if (main && detailed) lines.push(`Main [P] · ${summary(main, true)} · Context: ${main.last}`);
  for (const row of rows.values()) lines.push(`${row.label} · ${summary(row, detailed)}` + (detailed ? ` · Last request: ${row.last}` : ''));
  for (const row of [...(main ? [main] : []), ...rows.values()]) {
    addCounts(total.counts, row.counts);
    total.incomplete ||= row.incomplete;
  }
  if (main || rows.size > 1) lines.push(`${total.label} · ${summary(total, detailed)}`);
  return lines;
}

// Display snapshots are never read as accounting records. Only Pi's native usage entries carry measured totals.
export function registerUsage(pi: ExtensionAPI) {
  pi.registerEntryRenderer<{ lines: string[] }>(displayType, (entry, _, theme) => {
    const lines = entry.data?.lines;
    if (!Array.isArray(lines) || !lines.every(s => typeof s === 'string' && /^[ -~·]+$/.test(s))) return undefined;
    return turnDisplay(lines, theme);
  });
}
function sourceOf(note: string | undefined, model: string): Source {
  try {
    const s = JSON.parse(note ?? 'null');
    if (typeof s?.id === 'string' && /^[A-J]$/.test(s.actor) && Number.isSafeInteger(s.capacity)) return s;
  } catch { /* Older native records have no participant identity. */ }
  return { id: `legacy:${model}`, actor: '?', capacity: 0 };
}
export function usageReport(ctx: ExtensionContext, active?: { identities: Source[]; privateUsage: Rows; cacheChecks: Map<string, string> }) {
  const rows: Rows = new Map(), main = newRow('Main');
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === 'message' && entry.message.role === 'assistant') include(main, entry.message.usage);
    if (entry.type === 'usage' && entry.kind === 'participant') {
      const model = `${entry.provider}/${entry.model}`;
      add(rows, sourceOf(entry.note, model), model, entry.usage);
    }
    if (entry.type === 'custom' && entry.customType === missingType) {
      const data = entry.data as { note?: string; model?: string };
      if (typeof data?.model === 'string') add(rows, sourceOf(data.note, data.model), data.model, undefined);
    }
  }
  const current = ctx.getContextUsage();
  main.last = context(current?.tokens, current?.contextWindow);
  for (const [id, row] of rows) {
    const current = active?.identities.find(s => s.id === id);
    row.label = current ? row.label.replace(/^\[.\]/, `[${current.actor}]`) : `${row.label} (previous)`;
  }
  const lines = report(rows, main, true);
  for (const check of active?.cacheChecks.values() ?? []) lines.push(check);
  for (const row of active?.privateUsage.values() ?? []) lines.push(`Private (this connection) · ${row.label} · ${summary(row, true)} · Last request: ${row.last}`);
  return lines.join('\n');
}

// Copy only known numeric fields. Provider extensions may contain request data.
function nativeUsage(u: Counts & { cost?: Partial<UsageRecord['usage']['cost']> }): UsageRecord['usage'] {
  const { input, output, cacheRead, cacheWrite, cost } = u;
  const amount = (n?: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
  return { input, output, cacheRead, cacheWrite, totalTokens: totalTokens(u), cost: {
    input: amount(cost?.input), output: amount(cost?.output), cacheRead: amount(cost?.cacheRead),
    cacheWrite: amount(cost?.cacheWrite), total: amount(cost?.total),
  } };
}

// Inspect the prepared Codex payload, not the journal. Retain only digests
// in memory. Input bytes are not a count of cache-eligible provider tokens.
function fingerprint(payload: unknown, endpoint: string) {
  const { prompt_cache_key, input, ...configuration } = payload as Record<string, unknown>;
  const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
  if (!Array.isArray(input)) throw Error('Expected Codex input items');
  const items = input.map(item => digest(JSON.stringify(item)));
  const bytes = Buffer.from(JSON.stringify(input));
  const blocks: string[] = [];
  for (let i = 0; i + 256 <= Math.min(bytes.length, 65536); i += 256) blocks.push(digest(bytes.subarray(i, i + 256)));
  return { key: typeof prompt_cache_key === 'string' ? digest(prompt_cache_key) : undefined,
    instructions: digest(JSON.stringify(configuration.instructions ?? null)),
    tools: digest(JSON.stringify(configuration.tools ?? null)),
    configuration: digest(JSON.stringify([endpoint, configuration])), input: digest(bytes), blocks, items };
}
type Fingerprint = ReturnType<typeof fingerprint>;
function compare(previous: Fingerprint | undefined, next: Fingerprint) {
  if (!previous) return { first: true } as const;
  let n = 0;
  while (n < next.blocks.length && next.blocks[n] === previous.blocks[n]) n++;
  // A long byte match can still stop inside a message or before temporary results.
  let matchingItems = 0;
  while (matchingItems < next.items.length && next.items[matchingItems] === previous.items[matchingItems]) matchingItems++;
  // Only labels, flags and counts may enter usage notes.
  return { first: false, key: !next.key ? 'absent' : previous.key === next.key ? 'unchanged' : 'changed',
    configuration: previous.configuration === next.configuration ? 'unchanged' : 'changed',
    ...(previous.instructions !== next.instructions && { instructionsChanged: true }),
    ...(previous.tools !== next.tools && { toolsChanged: true }),
    identical: next.input === previous.input, matchingBytes: n * 256,
    matchingItems, previousItems: previous.items.length } as const;
}
function describe(check: ReturnType<typeof compare>) {
  if (check.first) return 'first request';
  const prefix = check.identical ? 'identical input' : `matching input: ${check.matchingBytes}+ bytes`;
  return `key ${check.key} · configuration ${check.configuration} · ${prefix} · ${check.matchingItems}/${check.previousItems} previous items match` +
    (check.toolsChanged ? ' · tools changed' : '') + (check.instructionsChanged ? ' · instructions changed' : '');
}

// Provider errors can echo input, response text, keys or local paths. Only
// fixed categories may cross into a public notice or accounting entry.
export function publicFailure(reply: Awaited<ReturnType<Completion>>) {
  if (reply.stopReason === 'stop' || reply.stopReason === 'toolUse') return;
  if (reply.stopReason === 'length') return 'output limit reached';
  if (reply.stopReason === 'aborted') return 'request cancelled';
  const message = reply.errorMessage ?? '';
  if (/rate.limit|too many requests|usage limit|quota exceeded|\b429\b/i.test(message)) return 'provider usage limit';
  if (/unauthorized|invalid.api.key|token expired|\b401\b/i.test(message)) return 'authentication error';
  if (/context.length|context window|too many tokens/i.test(message)) return 'context limit reached';
  if (/timed? ?out|timeout/i.test(message)) return 'request timeout';
  if (/socket|econnreset|fetch failed|connection (closed|lost)|network error/i.test(message)) return 'connection error';
  if (/invalid.request|invalid input|not supported|\b400\b/i.test(message)) return 'request rejected';
  return 'incomplete provider response';
}

export type Meter = {
  options: NonNullable<Parameters<Completion>[2]>;
  record(model: Choice, reply: Awaited<ReturnType<Completion>>): void;
  compaction?(model: Choice, usage: UsageRecord['usage']): void;
};

export function participantUsage(pi: ExtensionAPI, current: () => boolean, warn: () => void) {
  const previous = new Map<string, Fingerprint>();
  const cacheChecks = new Map<string, string>();
  const privateRows: Rows = new Map();
  let warned = false;
  function safely(write: () => void) {
    try { write(); } catch {
      if (warned) return;
      warned = true;
      try { warn(); } catch { /* A closed UI must not block delivery. */ }
    }
  }
  return {
    privateRows, cacheChecks,
    privateCall(source: Source): Meter {
      const count: NonNullable<Meter['compaction']> = (model, usage) => {
        if (current()) safely(() => add(privateRows, source, `${model.provider}/${model.id}`, usage));
      };
      return { options: { cacheRetention: 'none' }, record: (model, reply) => count(model, reply.usage), compaction: count };
    },
    publicTurn(main?: Row) {
      const turn = randomUUID(), rows: Rows = new Map();
      return {
        call(source: Source, history: { reason: 'session' | 'temporary'; rows: number }, retry: boolean): Meter {
          let call = 0, prepared: Fingerprint | undefined;
          return { compaction(model, usage) {
            if (current()) safely(() => {
              const note = JSON.stringify({ ...source, turn, history, phase: 'compaction' });
              pi.appendUsage({ kind: 'participant', provider: model.provider, model: model.id, note, usage: nativeUsage(usage) });
              add(rows, source, `${model.provider}/${model.id}`, usage);
            });
          }, options: { onPayload(payload, resolved) {
            if (resolved.api !== 'openai-codex-responses') return;
            try { prepared = fingerprint(payload, resolved.baseUrl); } catch { prepared = undefined; }
          } }, record(model, reply) {
            const phase = call++ ? 'continuation' : retry ? 'retry' : 'initial';
            if (current()) safely(() => {
              const cacheCheck = prepared && compare(previous.get(source.id), prepared);
              const failure = publicFailure(reply);
              const note = JSON.stringify({ ...source, turn, history, phase, cacheCheck, failure });
              if (prepared && cacheCheck) {
                if (!failure) previous.set(source.id, prepared);
                cacheChecks.set(source.id, `[${source.actor}] Codex · ${describe(cacheCheck)} · ${measured(reply.usage) ? number(reply.usage.cacheRead) : 'unknown'} cached tokens · ${history.rows} rows (${history.reason}, ${phase})`);
              }
              const label = `${model.provider}/${model.id}`;
              if (measured(reply.usage)) {
                pi.appendUsage({ kind: 'participant', provider: model.provider, model: model.id, note, usage: nativeUsage(reply.usage) });
              } else pi.appendEntry(missingType, { note, model: label });
              add(rows, source, label, reply.usage);
            });
            prepared = undefined;
          } };
        },
        finish() {
          if (rows.size && current()) safely(() => pi.appendEntry(displayType, { lines: report(rows, main) }));
        },
      };
    },
  };
}
