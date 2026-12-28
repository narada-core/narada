import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateSummaryWithUsage, getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';

const scopes = ['This session', 'This project', 'All projects', 'Built-in'];
type Value = number | 'Off';
const label = (value: Value) => value === 'Off' ? value : `${value}%`;
const percentage = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100;
const key = (text: string) => createHash('sha256').update(text).digest('hex');

// One file per scope. Do not put automatic request settings in the transcript or repository.
type Timing = 'On' | 'Off';
function read(path: string): Value | undefined;
function read(path: string, timing: true): Timing | undefined;
function read(path: string, timing = false): Value | Timing | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value === 'Off' || (timing ? value === 'On' : percentage(value))) return value;
    throw Error('Invalid threshold');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function save(path: string, value?: Value | Timing) {
  if (value === undefined) return rmSync(path, { force: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export default function register(pi: ExtensionAPI, dir = join(getAgentDir(), 'auto-compact')) {
  let busy = false, attempted = false;
  const interactive = (ctx: ExtensionContext) => ctx.hasUI && ctx.mode === 'tui';
  function settings(ctx: ExtensionContext) {
    const cwd = resolve(ctx.cwd);
    const project = key(process.platform === 'win32' ? cwd.toLowerCase() : cwd);
    const paths = [`session-${key(ctx.sessionManager.getSessionId())}`, `project-${project}`, 'default'].map(id => join(dir, `${id}.json`));
    const timingPaths = paths.map(path => path.replace(/\.json$/, '-mid-turn.json'));
    const timings = [...timingPaths.map(path => read(path, true)), 'Off'];
    const timingSource = timings.findIndex(v => v !== undefined);
    const midTurn = timings[timingSource] === 'On';
    const timingStatus = `${timings[timingSource]} (${scopes[timingSource]})`;
    const values = [...paths.map(path => read(path)), 35];
    const source = values.findIndex(v => v !== undefined);
    const effective = values[source]!;
    const status = `${label(effective)} (${scopes[source]})`;
    const rows = paths.map((_, i) => {
      const inherited = values.slice(i + 1).find(v => v !== undefined)!;
      const reset = i === 2 ? 'Use built-in 35%' : `Inherit (${label(inherited)})`;
      const timingReset = i === 2 ? 'Use built-in Off' : `Inherit (${timings.slice(i + 1).find(v => v !== undefined)})`;
      const timing = `Mid-turn compaction: ${timings[i] ?? timingReset}`;
      return { reset, timing, timingReset, text: `${scopes[i]}: ${values[i] === undefined ? i === 2 ? '35% (Built-in)' : reset : label(values[i])}` };
    });
    return { paths, effective, status, rows, midTurn, timingPaths, timingStatus };
  }
  function load(ctx: ExtensionContext) {
    try { return settings(ctx); } catch {
      ctx.ui.notify('Cannot read /auto-compact settings. Pi will use its native settings.', 'warning');
      return undefined;
    }
  }
  async function compact(ctx: ExtensionContext, automatic: boolean) {
    if (busy || !ctx.isIdle() || ctx.hasPendingMessages()) {
      if (!automatic) ctx.ui.notify('Wait for Main to finish.', 'warning');
      return;
    }
    busy = true;
    try {
      // Pi reports ctx.compact() as manual, even for an automatic request.
      if (automatic) pi.events.emit('narada:threshold-main', true);
      await new Promise<void>((resolve, reject) => ctx.compact({ onComplete: () => resolve(), onError: reject }));
    } catch { ctx.ui.notify('Main compaction did not complete.', 'warning'); }
    finally {
      busy = false;
      if (automatic) pi.events.emit('narada:threshold-main', false);
    }
  }
  pi.on('before_agent_start', () => { attempted = false; });
  pi.on('session_before_compact', (event, ctx) => {
    // Do not intercept overflow recovery or manual compaction.
    if (!interactive(ctx) || event.reason !== 'threshold') return;
    const limit = load(ctx)?.effective;
    const window = ctx.model?.contextWindow;
    if (limit === 'Off' || (limit !== undefined && window && event.preparation.tokensBefore * 100 < limit * window)) {
      return { cancel: true };
    }
    attempted = true;
    return undefined;
  });
  pi.on('turn_end', async (event, ctx) => {
    if (!interactive(ctx) || busy || event.outcome !== 'completed' || ctx.signal?.aborted || !ctx.model ||
        !event.toolResults.length || !event.context.canContinue || event.entries.some(e => e.type === 'compaction')) return;
    const state = load(ctx);
    if (!state?.midTurn || state.effective === 'Off') return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || !usage.contextWindow || usage.tokens * 100 < state.effective * usage.contextWindow) return;

    // ctx.compact() aborts a live run. Instead, append a Pi boundary draft. Keep the
    // last assistant request and its tool results together for the next response.
    const entries = event.context.contextEntries;
    const cut = entries.findIndex(e => e.sourceEntry.id === event.messageEntryId);
    if (cut < 1) return;
    const prefix = entries.slice(0, cut);
    const previous = prefix.find(e => e.sourceEntry.type === 'compaction')?.sourceEntry;
    const messages = prefix.flatMap(e => e.sourceEntry.type === 'compaction' ? [] : e.messages);
    if (!messages.length) return;
    busy = true;
    try {
      ctx.ui.notify(`Main mid-turn compaction: context use reached ${state.effective}%.`, 'info');
      const summary = await generateSummaryWithUsage(messages, ctx.model, undefined, undefined, undefined,
        ctx.signal, 'The task is still in progress. Preserve the user request and constraints. The latest tool results follow the summary.',
        previous?.type === 'compaction' ? previous.summary : undefined, ctx.thinkingLevel,
        ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry));
      if (ctx.signal?.aborted || !summary.text.trim()) return;
      return { entries: [...event.entries, { type: 'compaction' as const, summary: summary.text,
        firstKeptEntryId: event.messageEntryId, usage: summary.usage }] };
    } catch {
      if (!ctx.signal?.aborted) ctx.ui.notify('Mid-turn compaction failed. Main will keep the current context.', 'warning');
      return undefined;
    } finally { busy = false; }
  });
  pi.on('agent_settled', async (event, ctx) => {
    if (!interactive(ctx) || event.aborted || attempted || busy) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || !usage.contextWindow) return;
    const limit = load(ctx)?.effective;
    if (typeof limit !== 'number' || usage.tokens * 100 < limit * usage.contextWindow) return;
    attempted = true;
    ctx.ui.notify(`Main compaction: context use reached ${limit}%.`, 'info');
    await compact(ctx, true);
  });
  pi.registerCommand('auto-compact', {
    description: 'Set automatic Main compaction by context use for this session, this project or all projects.',
    async handler(_, ctx) {
      if (!interactive(ctx)) return;
      const { ui } = ctx;
      const session = ctx.sessionManager.getSessionId();
      const current = () => session === ctx.sessionManager.getSessionId();
      while (current()) {
        const state = load(ctx);
        if (!state) return;
        const percent = ctx.getContextUsage()?.percent;
        const title = `Automatic compaction — Main model\nContext used: ${percent == null ? 'Unknown' : `${percent.toFixed(1)}%`}\nEffective threshold: ${state.status}\nMid-turn compaction: ${state.timingStatus}`;
        const choice = await ui.select(title, [...state.rows.map(r => r.text), 'Compact now', 'Back']);
        if (!choice || choice === 'Back' || !current()) return;
        if (choice === 'Compact now') return compact(ctx, false);
        const i = state.rows.findIndex(r => r.text === choice);
        const row = state.rows[i];
        const action = await ui.select(scopes[i], ['Set percentage', 'Off', row.reset, row.timing, 'Back']);
        if (!action || action === 'Back') continue;
        let value: Value | Timing | undefined;
        const timing = action === row.timing;
        if (timing) {
          const mode = await ui.select(`Mid-turn compaction — ${scopes[i]}`, ['On', 'Off', row.timingReset, 'Back']);
          if (!mode || mode === 'Back') continue;
          if (mode === 'On' || mode === 'Off') value = mode;
        } else if (action === 'Set percentage') {
          const text = await ui.input('Context used (%) · Enter an integer from 1 to 100');
          if (text === undefined) continue;
          if (!/^\d+$/.test(text.trim()) || !percentage(Number(text))) {
            ui.notify('Enter an integer from 1 to 100.', 'error');
            continue;
          }
          value = Number(text);
        } else if (action === 'Off') value = 'Off';
        if (!current()) return;
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          save(timing ? state.timingPaths[i] : state.paths[i], value);
        } catch { ui.notify('Cannot save automatic compaction settings.', 'error'); continue; }
        const updated = load(ctx);
        if (updated) ui.notify(timing ? `${scopes[i]}: ${updated.rows[i].timing}. Effective: ${updated.timingStatus}.`
          : `${updated.rows[i].text}. Effective threshold: ${updated.status}.`, 'info');
      }
    },
  });
}
