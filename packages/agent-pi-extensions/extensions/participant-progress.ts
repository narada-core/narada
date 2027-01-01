import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { RunProgress } from '../communication/scheduler.js';
import type { CallDiagnostic } from './participant-usage.js';

// Keep the same word width at second, minute and hour boundaries. Space
// padding alone can change where the terminal wraps a line.
export function widgetClock(seconds: number) {
  const n = Math.max(0, seconds);
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

const key = 'narada:participant-round';
const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const outcomes = { completed: 'replied', failed: 'failed', abandoned: 'cancelled', silent: 'silent', 'timed out': 'timed out', 'compaction timed out': 'compaction timed out' };
const reasons = { declined: 'silent', empty: 'silent', held: 'draft pending', denied: 'blocked', discarded: 'discarded' };

export type PanelVisibility = () => 'all' | 'activity' | 'hidden';

// UI only. A late Main settlement must not overwrite a newer round.
export function participantProgress(ctx: ExtensionContext, current: () => boolean, display: (actor: string) => string, visibility: PanelVisibility = () => 'all') {
  const { ui } = ctx;
  const lines = new Map<number, { text: string; running: boolean }>();
  let latest = 0, shown = false;
  function paint() {
    if (!ctx.hasUI || !current()) return;
    // A slow participant can have many queued turns. Show older rounds only
    // while a request is running, not one terminal line per queued turn.
    const mode = visibility();
    const visible = mode === 'hidden' ? [] : [...lines]
      .filter(([id, line]) => line.running || (id === latest && mode === 'all')).map(([, line]) => line.text);
    if (!shown && !visible.length) return;
    try {
      ui.setWidget?.(key, visible.length ? visible : undefined, { placement: 'aboveEditor' });
      shown = !!visible.length;
    }
    catch { /* Terminal already closed. */ }
  }
  const create = () => roundProgress(ctx, current, display, (id, line, running = false) => {
    if (id !== latest && !lines.has(id)) return;
    if (line) lines.set(id, { text: line, running }); else lines.delete(id);
    paint();
  });
  let last = create();
  const active = new Set<typeof last>();
  return {
    paint, visible: () => shown,
    begin(continuation: boolean, left: number, repeat: boolean) {
      const number = continuation ? last.nextNumber() : 1;
      if (!active.has(last)) lines.delete(latest);
      const id = ++latest;
      const round = last = create();
      active.add(round);
      round.begin(id, number, left, repeat);
      return { ...round, finish(result: 'complete' | 'failed') {
        active.delete(round);
        round.finish(result);
        if (id !== latest && lines.delete(id)) paint();
      } };
    },
    prepareMain(possible: boolean) { last.prepareMain(possible); },
    mainStarted() { return last.mainStarted(); },
    clear() { if (!active.has(last)) last.close(); },
    close() {
      for (const round of active) round.close();
      last.close();
      lines.clear();
      shown = false;
      if (ctx.hasUI) try { ui.setWidget?.(key, undefined); } catch { /* Terminal already closed. */ }
    },
  };
}

function roundProgress(ctx: ExtensionContext, current: () => boolean, display: (actor: string) => string,
  paint: (id: number, line?: string, running?: boolean) => void) {
  const { ui } = ctx;
  const states = new Map<string, string>();
  const calls = new Map<string, CallDiagnostic>();
  const starts = new Map<string, number>();
  const failures = new Map<string, string>();
  function detail(actor: string, state: string) {
    if (state === 'running') return '';
    const call = calls.get(actor);
    const reason = state === 'failed' ? failures.get(actor) ?? call?.failure : undefined;
    const status = state === 'failed' && call?.http && call.http >= 400 ? ` (HTTP ${call.http})` : '';
    const split = call?.reasoning && call.output !== undefined
      ? ` · Thinking: ${call.reasoning} · Reply/tools: ${call.output - call.reasoning}`
      : call?.reasoningBudget ? ' · Split unknown' : '';
    const targets = call?.reasoningBudget && call.limit ? ` · Targets: ${call.reasoningBudget} thinking + ${call.limit - call.reasoningBudget} reply/tools` : '';
    const count = call && (call.limit || call.output !== undefined)
      ? ` [${call.output ?? '?'}${call.limit ? '/' + call.limit : ''} out]` : '';
    return `${reason ? ': ' + reason : ''}${status}${count}${split}${targets}`;
  }
  let serial = 0, number = 0, started = 0, runs = 0, silent = 0;
  let phase = '', main = '', remaining = 0, repeat = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  function stop() { clearInterval(timer); timer = undefined; }
  function draw() {
    if (!number || !ctx.hasUI || !ui.setWidget || !current()) return;
    // A terminal that closes mid-request must not interrupt a durable run.
    try { render(); } catch { stop(); }
  }
  const replied = () => [...states.values()].includes('replied');
  function render() {
    const fg = ui.theme.fg.bind(ui.theme);
    const now = performance.now();
    const elapsed = Math.max(0, now - started);
    const heading = `Round ${number}${phase ? ' ' + phase : ''}`;
    const parts = [phase === 'complete' ? heading : fg('accent', heading)];
    if (main) parts.push(main);
    if (phase === 'complete' && runs && silent === runs) {
      parts.push('All participants silent');
      for (const actor of states.keys()) {
        const count = detail(actor, 'silent');
        if (count) parts.push(fg('muted', actor + count));
      }
    }
    else if (phase === 'complete' && !runs && !main) parts.push('No scheduled turns');
    else for (const [actor, state] of states) {
      const color = state === 'running' ? 'accent' : state === 'draft pending' ? 'warning'
        : ['failed', 'timed out', 'compaction timed out', 'cancelled'].includes(state) ? 'error' : 'muted';
      const text = state === 'running' ? `${frames[Math.floor(elapsed / 150) % frames.length]} running ${widgetClock(Math.floor((now - (starts.get(actor) ?? started)) / 1000))}` : state;
      const partial = calls.get(actor)?.stop === 'length' && (state === 'replied' || state === 'draft pending');
      const label = partial ? `Output limit reached · Report ${state === 'replied' ? 'path published' : 'pending review'}` : text;
      const summary = `${display(actor)} ${label}`;
      const details = detail(actor, state);
      if (state === 'replied' && !partial) parts.push(summary + (details ? fg('muted', details) : ''));
      else parts.push(fg(partial ? 'warning' : color, summary + details));
    }
    if (remaining && (!phase || (phase === 'complete' && !main && replied()))) {
      parts.push(fg('muted', `${remaining} automatic side round${remaining === 1 ? '' : 's'} available`));
    } else if (phase === 'complete' && !main && !repeat) {
      parts.push(replied() ? 'Auto-reply limit reached' : 'No extra side round');
    }
    paint(serial, parts.join(' · '), [...states.values()].includes('running'));
  }
  return {
    nextNumber() { return !main && remaining > 0 && replied() ? number + 1 : 1; },
    begin(id: number, index: number, left: number, isRepeat: boolean) {
      number = index;
      stop(); serial = id; remaining = left; repeat = isRepeat;
      states.clear(); calls.clear(); failures.clear(); runs = silent = 0; phase = main = '';
      draw();
    },
    call(actor: string, result: CallDiagnostic) { calls.set(actor, result); },
    failed(actor: string, reason: string) { failures.set(actor, reason); },
    progress(event: RunProgress) {
      if (event.state === 'running') {
        starts.set(event.actor, performance.now());
        calls.delete(event.actor);
        failures.delete(event.actor);
        for (const [id, state] of states) if (state === 'queued') states.delete(id);
        if (!timer) started = performance.now();
        states.set(event.actor, 'running');
        for (const actor of event.queued) if (actor !== event.actor) states.set(actor, 'queued');
        if (!timer && ctx.hasUI && current()) timer = setInterval(draw, 150);
      } else {
        const state = event.reason ? reasons[event.reason] : outcomes[event.state];
        states.set(event.actor, state);
        runs++;
        if (state === 'silent') silent++;
        if (![...states.values()].includes('running')) stop();
      }
      draw();
    },
    finish(result: 'complete' | 'failed') {
      stop(); phase = result;
      for (const [id, state] of states) {
        if (state === 'queued') states.delete(id);
        if (state === 'running') states.set(id, 'failed');
      }
      if (result === 'complete' && states.size && [...states.values()].every(state => state === 'cancelled')) phase = 'cancelled';
      draw();
    },
    prepareMain(possibleReply: boolean) {
      // Do not show the last exchange while Main answers an unrelated prompt.
      if (number && phase && (!possibleReply || !replied() || main)) this.close();
    },
    mainStarted() {
      const id = serial;
      remaining = 0; main = 'Main replying'; draw();
      return (result: string) => {
        if (serial !== id) return;
        main = result || 'Exchange complete · Auto-reply limit reached';
        draw();
      };
    },
    close() {
      stop(); number = remaining = 0;
      try { paint(serial); } catch { /* Terminal already closed. */ }
      serial++;
    },
  };
}
