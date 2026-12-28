import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';

const defaults = { enabled: false, minutes: 30, minimum: 20, participants: true };
type Settings = typeof defaults;
const inRange = (n: number, max: number) => Number.isInteger(n) && n >= 1 && n <= max;

// Keep consent outside the transcript. Imported messages must not enable paid requests.
function load(path: string): Settings {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof data.enabled === 'boolean' && typeof data.participants === 'boolean' &&
        inRange(data.minutes, 1440) && inRange(data.minimum, 100)) return data;
    throw Error('Invalid idle compaction settings');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaults };
    throw error;
  }
}

export default function register(pi: ExtensionAPI, dir = join(getAgentDir(), 'idle-compaction')) {
  let current: ReturnType<typeof start> | undefined;
  function start(ctx: ExtensionContext) {
    const session = ctx.sessionManager.getSessionId();
    const path = join(dir, createHash('sha256').update(session).digest('hex') + '.json');
    let config: Settings;
    try { config = load(path); } catch {
      config = { ...defaults };
      ctx.ui.notify('Cannot read idle compaction settings. Idle compaction is off.', 'warning');
    }
    let timer: NodeJS.Timeout | undefined;
    let generation = 0, busy = 0, mainBusy = false, stopped = false, compacting = false;
    const valid = () => !stopped && ctx.sessionManager.getSessionId() === session;
    function cancel() {
      generation++;
      clearTimeout(timer);
    }
    function arm() {
      cancel();
      if (!valid() || busy || mainBusy || !config.enabled) return;
      const token = generation;
      const ready = () => token === generation && valid() && ctx.isIdle() && !ctx.hasPendingMessages();
      async function run() {
        if (!ready()) return;
        if ((ctx.getContextUsage()?.percent ?? 0) >= config.minimum) {
          // Pi reports extension compactions as manual. Do not trigger /compact links.
          compacting = true;
          pi.events.emit('narada:idle-main', true);
          try {
            await new Promise<void>((resolve, reject) => ctx.compact({ onComplete: () => resolve(), onError: reject }));
          } catch {
            if (ready()) ctx.ui.notify('Main idle compaction did not complete.', 'warning');
          } finally {
            compacting = false;
            if (valid()) pi.events.emit('narada:idle-main', false);
          }
        }
        if (ready() && config.participants) pi.events.emit('narada:idle-participants', { minimum: config.minimum, ready });
      }
      timer = setTimeout(() => {
        void run().catch(() => { if (valid()) ctx.ui.notify('Idle compaction stopped.', 'warning'); });
      }, config.minutes * 60_000);
      timer.unref();
    }
    const unsubscribe = pi.events.on('narada:participant-work', async completion => {
      cancel();
      busy++;
      try { await completion; } finally { busy--; arm(); }
    });
    arm();
    return {
      stop() { stopped = true; cancel(); unsubscribe(); },
      begin() { mainBusy = true; cancel(); },
      end() { mainBusy = false; arm(); },
      compacted() { if (!compacting) arm(); },
      async menu() {
        const { ui } = ctx;
        const state = (value: boolean) => value ? 'On' : 'Off';
        while (valid()) {
          const labels = [`Compact after inactivity: ${state(config.enabled)}`, `Inactivity (minutes): ${config.minutes}`,
            `Minimum context use: ${config.minimum}%`, `Include participants: ${state(config.participants)}`];
          const choice = await ui.select('Idle compaction · This session only', [...labels, 'Back']);
          if (!choice || choice === 'Back' || !valid()) return;
          const next = { ...config };
          if (choice === labels[0] || choice === labels[3]) {
            const key = choice === labels[0] ? 'enabled' : 'participants';
            const change = state(!config[key]);
            if (await ui.select(choice, [`${state(config[key])} · Current`, change, 'Back']) !== change) continue;
            next[key] = !config[key];
            if (next.enabled && next[key] && !await ui.confirm('Enable idle compaction for this session?',
              `Pi can send ${next.participants ? 'Main and separate public and private participant histories' : 'Main history'} to providers for summaries. Charges can apply.`)) continue;
          } else {
            const key = choice === labels[1] ? 'minutes' : 'minimum';
            const max = key === 'minutes' ? 1440 : 100;
            const text = await ui.input(`${choice.split(':')[0]} (1–${max})`, String(config[key]));
            if (!text) continue;
            if (!/^\d+$/.test(text.trim()) || !inRange(Number(text), max)) {
              ui.notify(`Enter an integer from 1 to ${max}.`, 'error');
              continue;
            }
            next[key] = Number(text);
          }
          if (!valid()) return;
          const temp = `${path}.${randomUUID()}.tmp`;
          try {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
            renameSync(temp, path);
            config = next;
            arm();
          } catch { ui.notify('Cannot save idle compaction settings.', 'error'); }
          finally { rmSync(temp, { force: true }); }
        }
      },
    };
  }
  pi.on('session_start', (_, ctx) => {
    current?.stop();
    current = ctx.hasUI && ctx.mode === 'tui' ? start(ctx) : undefined;
  });
  pi.on('session_shutdown', () => { current?.stop(); current = undefined; });
  pi.on('before_agent_start', () => { current?.begin(); });
  pi.on('agent_settled', () => current?.end());
  pi.on('session_tree', () => current?.end());
  pi.on('session_compact', () => current?.compacted());
  pi.registerCommand('idle-compaction', {
    description: 'Set idle compaction for Main and optional participants in this session.',
    async handler() { await current?.menu(); },
  });
}
