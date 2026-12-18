import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export const slots = 'ABCDEFGHIJ';
export type ListState = { query: string; row: number };
export type Entry = { label: string; actor?: string; detail?: string };
export type Selection = { label: string; shortcut?: 'Rename' | 'Remove' };

const loadTui = () => import(pathToFileURL(
  createRequire(import.meta.resolve('@earendil-works/pi-coding-agent')).resolve('@earendil-works/pi-tui')).href);

// A fresh editor has no public history, follow-up shortcut or external-editor temp file.
export async function privateQuestion(ui: ExtensionContext['ui'], recipient: string, signal: AbortSignal) {
  const { Editor, truncateToWidth, wrapTextWithAnsi } = await loadTui();
  if (signal.aborted) return;
  return ui.custom<string | undefined>((tui, theme, keys, done) => {
    const editor = new Editor(tui, { borderColor: (line: string) => theme.fg('accent', line) });
    const cancel = () => done(undefined);
    signal.addEventListener('abort', cancel, { once: true });
    editor.onSubmit = (text: string) => done(text);
    return {
      get focused() { return editor.focused; },
      set focused(value: boolean) { editor.focused = value; },
      invalidate() { editor.invalidate(); },
      dispose() { signal.removeEventListener('abort', cancel); },
      render(width) {
        const title = theme.fg('accent', `Private → ${recipient}`);
        return [...wrapTextWithAnsi(title, width),
          ...wrapTextWithAnsi(theme.fg('muted', 'This participant remembers private messages separately from Main during this connection.'), width),
          ...editor.render(width),
          theme.fg('muted', truncateToWidth('Enter Send · Shift+Enter New line · Esc Cancel', width))];
      },
      handleInput(data) {
        if (keys.matches(data, 'tui.select.cancel')) return cancel();
        editor.handleInput(data);
        tui.requestRender();
      },
    };
  });
}

// Render transient text, not a Pi message, notification, or editable public draft.
export async function privateReply(ui: ExtensionContext['ui'], recipient: string, text: string, signal: AbortSignal) {
  const { truncateToWidth, wrapTextWithAnsi } = await loadTui();
  if (signal.aborted) return;
  let top = 0, end = 0;
  return ui.custom<void>((tui, theme, keys, done) => {
    const close = () => done();
    signal.addEventListener('abort', close, { once: true });
    return {
      invalidate() {},
      dispose() { signal.removeEventListener('abort', close); },
      render(width) {
        const lines = wrapTextWithAnsi(text, Math.max(1, width));
        const height = Math.max(1, Math.min(20, tui.terminal.rows - 6));
        end = Math.max(0, lines.length - height);
        top = Math.min(top, end);
        return [theme.fg('accent', truncateToWidth(`Private reply · ${recipient}`, width)),
          ...lines.slice(top, top + height),
          theme.fg('muted', truncateToWidth(`${end ? '↑ ↓ Scroll · ' : ''}Enter or Esc Close`, width))];
      },
      handleInput(data) {
        if (keys.matches(data, 'tui.select.cancel') || keys.matches(data, 'tui.select.confirm')) return close();
        if (keys.matches(data, 'tui.select.up')) top = Math.max(0, top - 1);
        if (keys.matches(data, 'tui.select.down')) top = Math.min(end, top + 1);
        tui.requestRender();
      },
    };
  });
}

export async function pickParticipant(ctx: ExtensionContext, entries: Entry[], state: ListState, paused: boolean, maximum = slots.length) {
  const { matchesKey, truncateToWidth, wrapTextWithAnsi } = await loadTui();
  const count = entries.filter(e => e.actor).length;
  const add = entries.find(e => e.label === 'Add participant');
  const filter = () => entries.filter(e => e.label.toLowerCase().includes(state.query.toLowerCase()));
  let rows = filter(), help = false;
  state.row = Math.min(state.row, Math.max(0, rows.length - 1));
  return ctx.ui.custom<Selection | undefined>((tui, theme, keys, done) => ({
    invalidate() {},
    render(width) {
      const clip = (text: string) => truncateToWidth(text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), width);
      const muted = (text: string) => theme.fg('muted', clip(text));
      const wrap = (text: string) => wrapTextWithAnsi(text, Math.max(1, width)).map(muted);
      if (help) return [theme.fg('accent', 'Participant help'), '', ...wrap([
        'Type to filter by name or model. Backspace deletes one character.',
        `↑ ↓ Select   Enter Open   ${add ? 'Tab Add' : 'List full'}   Ctrl+R Rename   Ctrl+D Remove`,
        'Select Private message or use /dm NAME. Wait for the private editor before you type the message.',
        'A list change starts a new public history. Remaining participants keep rules for remaining sources. Only new messages are sent.',
        'Pause stops requests but keeps recording. Disconnect stops recording.',
        'Esc Back',
      ].join('\n')), ''];
      const start = Math.min(Math.max(0, state.row - 4), Math.max(0, rows.length - 9));
      const selected = rows[state.row];
      return [theme.fg('accent', clip(`Participants · ${count}/${maximum} · ${paused ? 'Paused' : count ? 'Connected' : 'Disconnected'}`)),
        muted(state.query ? `Filter: ${state.query}` : 'Type to filter'), '',
        ...(!rows.length ? [muted('No matches')] : []),
        ...rows.slice(start, start + 9).map((item, i) => {
          const active = start + i === state.row;
          const line = clip(`${active ? '> ' : '  '}${item.label}`);
          return active ? theme.fg('accent', line) : line;
        }), '', ...(selected?.detail ? wrap(selected.detail) : []),
        ...wrap(['↑ ↓ Select', 'Enter Open', add ? 'Tab Add' : 'List full', selected?.actor ? 'Ctrl+R Rename   Ctrl+D Remove' : '', 'F1 Help', 'Esc Close'].filter(Boolean).join('   ')), ''];
    },
    handleInput(data) {
      const cancel = keys.matches(data, 'tui.select.cancel');
      const enter = keys.matches(data, 'tui.select.confirm');
      const item = rows[state.row];
      if (help) {
        if (cancel || enter || matchesKey(data, 'f1')) help = false;
      } else if (matchesKey(data, 'f1')) help = true;
      else if (cancel) return done(undefined);
      else if (add && (matchesKey(data, 'tab') || matchesKey(data, 'ctrl+i'))) return done(add);
      else if (matchesKey(data, 'backspace') || /^[\p{L}\p{N} ._\/-]+$/u.test(data)) {
        state.query = matchesKey(data, 'backspace') ? Array.from(state.query).slice(0, -1).join('') : (state.query + data).slice(0, 128);
        rows = filter();
        state.row = 0;
      } else if (item) {
        if (enter) return done(item);
        if (item.actor && matchesKey(data, 'ctrl+r')) return done({ ...item, shortcut: 'Rename' });
        if (item.actor && matchesKey(data, 'ctrl+d')) return done({ ...item, shortcut: 'Remove' });
        if (keys.matches(data, 'tui.select.up')) state.row = (state.row + rows.length - 1) % rows.length;
        if (keys.matches(data, 'tui.select.down')) state.row = (state.row + 1) % rows.length;
      }
      tui.requestRender();
    },
  }));
}
