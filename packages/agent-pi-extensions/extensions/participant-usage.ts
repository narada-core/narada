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
  return providerFailure(reply.errorMessage ?? '');
}
export function providerFailure(message: string) {
  if (/rate.limit|too many requests|usage limit|quota exceeded|\b429\b/i.test(message)) return 'provider usage limit';
  if (/unauthorized|invalid.api.key|token expired|\b401\b/i.test(message)) return 'authentication error';
  if (/context.length|context window|too many tokens/i.test(message)) return 'context limit reached';
  if (/timed? ?out|timeout/i.test(message)) return 'request timeout';
  if (earlyStreamEnd.test(message)) return 'stream ended before completion';
  if (/socket|econnreset|fetch failed|connection (closed|lost)|network error/i.test(message)) return 'connection error';
  if (/invalid.request|invalid input|not supported|\b400\b/i.test(message)) return 'request rejected';
  return 'incomplete provider response';
}

// Only fixed labels and numeric counters may leave the provider boundary.
// Error strings and response headers can contain prompts, credentials or URLs.
export type CallDiagnostic = {
  attemptId: string; sdk?: ReturnType<typeof sdkDiagnostics>;
  stop: string; failure?: string; http?: number; code?: string; output?: number; limit?: number;
  reasoning?: number; reasoningBudget?: number;
  transportCode?: string; streamEnd?: 'before_completion' | 'unknown';
};
// Pi exposes the final error, not the raw provider events. A socket error alone
// does not establish whether the provider sent a terminal event.
const earlyStreamEnd = /OpenAI Responses stream ended before a terminal response event|WebSocket stream closed before response\.completed/i;
const transportCodes = ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH'];
function transportDiagnostic(message: string) {
  const streamEnd = earlyStreamEnd.test(message) ? 'before_completion' as const : 'unknown' as const;
  const known = transportCodes.find(value => new RegExp(`\\b${value}\\b`, 'i').test(message));
  const close = /\bWebSocket closed (100[0-3]|100[5-9]|101[0-5])\b/i.exec(message);
  const transportCode = known ?? (close ? `WS_${close[1]}` : /WebSocket (stream )?closed/i.test(message) ? 'WS_CLOSED'
    : streamEnd === 'before_completion' ? 'STREAM_EOF' : /\bfetch failed\b/i.test(message) ? 'FETCH_FAILED' : 'unknown');
  return { transportCode, streamEnd };
}
const knownCodes = [...transportCodes, 'server_error', 'rate_limit_exceeded', 'context_length_exceeded', 'invalid_request_error',
  'insufficient_quota', 'overloaded_error', 'content_filter', 'max_output_tokens'];
// SDK diagnostics can contain stacks, URLs, headers, response bodies and request text.
// Select individual primitives, never a provider object or an arbitrary error string.
function sdkDiagnostics(raw: unknown) {
  if (!Array.isArray(raw)) return;
  const pick = (value: unknown, allowed: string[]) => typeof value === 'string' && allowed.includes(value) ? value : undefined;
  const rows = [];
  for (const entry of raw.slice(-4)) {
    const type = pick(entry?.type, ['provider_transport_failure', 'pi_messages_response_failure']);
    if (!type) continue;
    const d = entry.details, error = entry.error;
    const name = pick(error?.name, ['Error', 'TypeError', 'AbortError', 'TimeoutError', 'APIError', 'WebSocketError', 'PiMessagesResponseError']);
    const code = pick(error?.code, knownCodes);
    if (type === 'provider_transport_failure') {
      rows.push({ type, name, code,
        configuredTransport: pick(d?.configuredTransport, ['sse', 'websocket', 'websocket-cached', 'auto']),
        fallbackTransport: pick(d?.fallbackTransport, ['sse']),
        eventsEmitted: typeof d?.eventsEmitted === 'boolean' ? d.eventsEmitted : undefined,
        phase: pick(d?.phase, ['before_message_stream_start', 'after_message_stream_start']),
        requestBytes: Number.isSafeInteger(d?.requestBytes) && d.requestBytes >= 0 ? d.requestBytes : undefined });
    } else {
      rows.push({ type, name, code, status: Number.isInteger(d?.status) && d.status >= 100 && d.status <= 599 ? d.status : undefined });
    }
  }
  return rows.length ? rows : undefined;
}
function diagnostic(reply: Awaited<ReturnType<Completion>>, limit?: number, http?: number): CallDiagnostic {
  const stop = ['stop', 'toolUse', 'length', 'aborted', 'error'].includes(reply.stopReason) ? reply.stopReason : 'unknown';
  const failure = publicFailure(reply);
  const code = failure && knownCodes.find(value => new RegExp(`\\b${value}\\b`, 'i').test(reply.errorMessage ?? ''));
  const output = reply.usage?.output;
  const transport = stop === 'error' ? transportDiagnostic(reply.errorMessage ?? '') : undefined;
  // Pi also emits zero when the provider omits the reasoning breakdown.
  const reasoning = reply.usage?.reasoning;
  const split = reasoning && Number.isSafeInteger(reasoning) && reasoning > 0 && reasoning <= output ? { reasoning } : {};
  const sdk = failure && 'diagnostics' in reply ? sdkDiagnostics(reply.diagnostics) : undefined;
  return { attemptId: randomUUID(), sdk, stop, failure, code, http, limit, ...transport, ...split, output: measured(reply.usage) && Number.isSafeInteger(output) && output >= 0 ? output : undefined };
}

export type Meter = {
  options: NonNullable<Parameters<Completion>[2]>;
  record(model: Choice, reply: Awaited<ReturnType<Completion>>, limit?: number, reasoningBudget?: number): void;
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
        call(source: Source, history: { reason: 'session' | 'temporary'; rows: number }, retry: boolean,
          observe?: (result: CallDiagnostic) => void): Meter {
          let call = 0, prepared: Fingerprint | undefined, status: number | undefined;
          return { compaction(model, usage) {
            if (current()) safely(() => {
              const note = JSON.stringify({ ...source, turn, history, phase: 'compaction' });
              pi.appendUsage({ kind: 'participant', provider: model.provider, model: model.id, note, usage: nativeUsage(usage) });
              add(rows, source, `${model.provider}/${model.id}`, usage);
            });
          }, options: { onResponse(response) {
            const value = response.status;
            status = Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
          }, onPayload(payload, resolved) {
            if (resolved.api !== 'openai-codex-responses') return;
            try { prepared = fingerprint(payload, resolved.baseUrl); } catch { prepared = undefined; }
          } }, record(model, reply, limit, reasoningBudget) {
            const phase = call++ ? 'continuation' : retry ? 'retry' : 'initial';
            if (current()) safely(() => {
              const cacheCheck = prepared && compare(previous.get(source.id), prepared);
              const result = { ...diagnostic(reply, limit, status), reasoningBudget };
              observe?.(result);
              const { failure } = result;
              const note = JSON.stringify({ ...source, turn, history, phase, cacheCheck, ...result });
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
            status = undefined;
          } };
        },
        finish() {
          if (rows.size && current()) safely(() => pi.appendEntry(displayType, { lines: report(rows, main) }));
        },
      };
    },
  };
}
