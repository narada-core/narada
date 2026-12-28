import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export const slots = 'ABCDEFGHIJ';
export type ListState = { query: string; row: number };
export type Access = { files: string; tools: string; auto: string; publishing: string };
export type Entry = { label: string; route?: number; keywords?: string; values?: string; leaf?: string; access?: Access; individuallyPaused?: boolean; actor?: string; detail?: string; name?: string; model?: string; mode?: string; drafts?: number };
export type Selection = { label: string; route?: number; shortcut?: 'Rename' | 'Remove' };

const loadTui = () => import(pathToFileURL(
  createRequire(import.meta.resolve('@earendil-works/pi-coding-agent')).resolve('@earendil-works/pi-tui')).href);

// Pi's extension selector stops at the ends. Keep cyclic navigation local to participants.
type UI = ExtensionContext['ui'];
const searchText = (text: string) => stripVTControlCharacters(text).normalize('NFC').toLowerCase();
export type OptionCursor = { row: number; query?: string };
type OptionSettings = { signal?: AbortSignal; cursor?: OptionCursor; keywords?: string[] };
export async function pickOption(ui: UI, title: string, items: string[], { signal, cursor, keywords }: OptionSettings = {}) {
  if (!items.length || signal?.aborted) return;
  if (!ui.onTerminalInput || items.length === 1) return ui.select(title, items, { signal });
  const { wrapTextWithAnsi, matchesKey, truncateToWidth } = await loadTui();
  if (signal?.aborted) return;
  return ui.custom<string | undefined>((tui, theme, keys, done) => {
    // Keep original values for selection. Never match ANSI colour codes.
    const index = items.map((item, i) => searchText(`${item} ${keywords?.[i] ?? ''}`));
    let query = cursor?.query ?? '';
    const filter = () => {
      const words = searchText(query).trim().split(/\s+/);
      return items.filter((_, i) => words.every(word => index[i].includes(word)));
    };
    let rows = filter(), row = Math.min(cursor?.row ?? 0, Math.max(0, rows.length - 1));
    const cancel = () => done(undefined);
    signal?.addEventListener('abort', cancel, { once: true });
    return {
      invalidate() {},
      dispose() { signal?.removeEventListener('abort', cancel); },
      render(width) {
        const wrap = (text: string): string[] => wrapTextWithAnsi(text, Math.max(1, width));
        const heading = wrap(title);
        if (cursor) heading.push(truncateToWidth(`Search: ${query}▏`, width));
        const height = Math.max(1, Math.min(10, tui.terminal.rows - heading.length - 5));
        const start = Math.max(0, Math.min(row - Math.floor(height / 2), rows.length - height));
        const lines = rows.slice(start, start + height).flatMap((item, i) => {
          const active = start + i === row;
          return wrap((active ? ' → ' : '   ') + item).map(line => active ? theme.fg('accent', line) : line);
        });
        return [...heading.map(line => theme.fg('accent', line)), ...lines,
          ...(!rows.length ? wrap('No matches · Backspace to edit · Esc Back') : []),
          ...(rows.length > height ? wrap(`  (${row + 1}/${rows.length})`).map(line => theme.fg('muted', line)) : [])];
      },
      handleInput(data) {
        if (keys.matches(data, 'tui.select.cancel')) return cancel();
        if (keys.matches(data, 'tui.select.confirm') || data === '\n') {
          if (!rows.length) return;
          if (cursor) { cursor.row = row; cursor.query = query; }
          return done(rows[row]);
        }
        if (keys.matches(data, 'tui.select.up') || (!cursor && data === 'k')) {
          if (rows.length) row = (row + rows.length - 1) % rows.length;
        } else if (keys.matches(data, 'tui.select.down') || (!cursor && data === 'j')) {
          if (rows.length) row = (row + 1) % rows.length;
        } else if (cursor && (matchesKey(data, 'backspace') || /^[^\p{Cc}\p{Cf}]+$/u.test(data))) {
          query = matchesKey(data, 'backspace') ? Array.from(query).slice(0, -1).join('') : (query + data).slice(0, 128);
          rows = filter();
          row = 0;
        } else return;
        tui.requestRender();
      },
    };
  });
}

export async function confirmOption(ui: UI, title: string, message: string) {
  if (!ui.onTerminalInput) return ui.confirm(title, message);
  return await pickOption(ui, `${title}\n${message}`, ['Yes', 'No']) === 'Yes';
}

export async function pickModel(ctx: ExtensionContext, title: string, ids: string[]) {
  const { Input, fuzzyFilter, truncateToWidth } = await loadTui();
  const input = new Input();
  let rows = ids, row = 0;
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => ({
    get focused() { return input.focused; },
    set focused(value: boolean) { input.focused = value; },
    invalidate() { input.invalidate(); },
    render(width) {
      const clip = (s: string) => truncateToWidth(s.replace(/[\p{Cc}\p{Cf}]/gu, ' '), width);
      const height = Math.max(1, Math.min(14, tui.terminal.rows - 6));
      const start = Math.max(0, Math.min(row - Math.floor(height / 2), rows.length - height));
      const items = rows.slice(start, start + height).map((id, i) => start + i === row
        ? theme.fg('accent', clip(`> ${id}`)) : clip(`  ${id}`));
      return [theme.fg('accent', clip(`${title} · ${rows.length}/${ids.length}`)),
        ...input.render(width), ...(items.length ? items : [clip('No matching models')]),
        theme.fg('muted', clip('Type to search · ↑ ↓ Select · Enter Confirm · Esc Back'))];
    },
    handleInput(data) {
      if (keys.matches(data, 'tui.select.cancel')) return done(undefined);
      if (keys.matches(data, 'tui.select.confirm')) {
        if (rows.length) done(rows[row]);
        return;
      }
      if (keys.matches(data, 'tui.select.up')) row = row ? row - 1 : Math.max(0, rows.length - 1);
      else if (keys.matches(data, 'tui.select.down')) row = row + 1 < rows.length ? row + 1 : 0;
      else {
        const before = input.getValue();
        input.handleInput(data);
        const query = input.getValue();
        if (query !== before) {
          rows = query.trim() ? fuzzyFilter(ids, query.trim(), (id: string) => id) : ids;
          row = 0;
        }
      }
      tui.requestRender();
    },
  }));
}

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
export function privateReply(ui: ExtensionContext['ui'], recipient: string, text: string, signal: AbortSignal) {
  return viewText(ui, `Private reply · ${recipient}`, text, signal);
}

export async function viewText(ui: ExtensionContext['ui'], title: string, text: string, signal?: AbortSignal) {
  const { truncateToWidth, wrapTextWithAnsi } = await loadTui();
  if (signal?.aborted) return;
  let top = 0, end = 0;
  return ui.custom<void>((tui, theme, keys, done) => {
    const close = () => done();
    signal?.addEventListener('abort', close, { once: true });
    return {
      invalidate() {},
      dispose() { signal?.removeEventListener('abort', close); },
      render(width) {
        const lines = wrapTextWithAnsi(text, Math.max(1, width));
        const height = Math.max(1, Math.min(20, tui.terminal.rows - 6));
        end = Math.max(0, lines.length - height);
        top = Math.min(top, end);
        return [theme.fg('accent', truncateToWidth(title, width)),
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

const columns = ['Files', 'Tool results', 'Auto-reply', 'Publishing'] as const;
const cells = (a: Access) => [a.files, a.tools, a.auto, a.publishing];
const controls = [
  ['management', 'Main management'], ['files', 'Revoke all file access'],
  ['tools', 'Disable all tool result sharing'], ['auto', 'Disable all automatic replies'],
  ['publishing', 'Require approval for automatic publications'],
] as const;
export type Restriction = Exclude<typeof controls[number][0], 'management'>;
export type MatrixPosition = { row: number; column: number };
export async function pickPermission(ctx: ExtensionContext, entries: Entry[], management: boolean, pos: MatrixPosition) {
  const { matchesKey, truncateToWidth, visibleWidth } = await loadTui();
  const count = entries.length, total = count + controls.length;
  return ctx.ui.custom<{ actor?: string; column: number; control?: typeof controls[number][0] } | undefined>((tui, theme, keys, done) => ({
    invalidate() {},
    render(width) {
      const clip = (text: string) => truncateToWidth(text, width);
      const field = (s: string, n: number) => {
        const value = truncateToWidth(s, n - 1);
        return value + ' '.repeat(n - visibleWidth(value));
      };
      const wide = width >= 78;
      const first = wide ? width - 58 : Math.max(6, width - 18);
      const table = (who: string, values: readonly string[], selected = false) => clip(
        (selected ? '> ' : '  ') + field(who, first) + values.map((v, i) => {
          if (!wide && pos.column !== i) return '';
          const text = field(v, wide ? 14 : 16);
          return selected && i === pos.column ? theme.fg('accent', `[${text.trim()}]`) + ' '.repeat(Math.max(0, visibleWidth(text) - visibleWidth(text.trim()) - 2)) : text;
        }).join(''));
      const rows = entries.map((entry, i) => table(entry.name!, cells(entry.access!), i === pos.row));
      controls.forEach(([, label], i) => rows.push(clip(`${pos.row === count + i ? '> ' : '  '}${label}${i === 0 ? management ? ': On' : ': Off' : ''}`)));
      const height = Math.max(2, (tui.terminal?.rows ?? 24) - 7);
      const start = Math.max(0, Math.min(pos.row - Math.floor(height / 2), total - height));
      return [clip('Permissions · Configured access'), table('Participant', columns), ...rows.slice(start, start + height), '',
        clip(pos.row < count ? `${entries[pos.row].name} · ${columns[pos.column]}: ${cells(entries[pos.row].access!)[pos.column]}` : controls[pos.row - count][1]),
        clip('↑↓ Row   ←→ Permission   Enter Change   Esc Back')];
    },
    handleInput(data) {
      if (keys.matches(data, 'tui.select.cancel')) return done(undefined);
      if (keys.matches(data, 'tui.select.confirm')) return done({ actor: entries[pos.row]?.actor, column: pos.column, control: controls[pos.row - count]?.[0] });
      if (keys.matches(data, 'tui.select.down')) pos.row = (pos.row + 1) % total;
      if (keys.matches(data, 'tui.select.up')) pos.row = (pos.row + total - 1) % total;
      if (matchesKey(data, 'right')) pos.column = (pos.column + 1) % columns.length;
      if (matchesKey(data, 'left')) pos.column = (pos.column + columns.length - 1) % columns.length;
      tui.requestRender();
    },
  }));
}

export async function pickParticipant(ctx: ExtensionContext, entries: Entry[], state: ListState, maximum = slots.length, management = false, saved = true, commands: Entry[] = []) {
  const { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } = await loadTui();
  const count = entries.filter(e => e.actor).length;
  const add = entries.find(e => e.label === 'Add participant');
  const noMatch: Entry = { label: 'No matching participants or commands' };
  const filter = () => {
    const query = searchText(state.query).trim();
    if (!query) return entries;
    const words = query.split(/\s+/);
    const filtered = [...entries, ...commands].filter(e => {
      const text = searchText([e.label, e.name, e.model, e.keywords, e.values].join(' '));
      // A participant name alone should not expand every command for that participant.
      const leaf = e.leaf && searchText(`${e.leaf} ${e.values ?? ''}`);
      return words.every(word => text.includes(word)) && (!leaf || words.some(word => leaf.includes(word)));
    });
    return filtered.length ? filtered : [noMatch];
  };
  let rows = filter(), help = false;
  state.row = Math.min(state.row, Math.max(0, rows.length - 1));
  return ctx.ui.custom<Selection | undefined>((tui, theme, keys, done) => ({
    invalidate() {},
    render(width) {
      const clip = (text: string) => truncateToWidth(text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), width);
      const muted = (text: string) => theme.fg('muted', clip(text));
      const wrap = (text: string) => wrapTextWithAnsi(text, Math.max(1, width)).map(muted);
      if (help) return [theme.fg('accent', 'Participant help'), '', ...wrap([
        'Search by participant, model, command or setting. Example: Luna thinking. Backspace deletes one character.',
        `↑ ↓ Select   Enter Open   ${add ? 'Tab Add' : 'List full'}   Ctrl+R Rename   Ctrl+D Remove`,
        'Select Private message or use /dm NAME. Wait for the private editor before you type the message.',
        'A list change starts a new public history. Remaining participants keep rules for remaining sources. Only new messages are sent.',
        'Pause stops requests but keeps recording. Disconnect stops recording.',
        'Esc Back',
      ].join('\n')), ''];
      const selected = rows[state.row];
      const matches = rows[0] === noMatch ? 0 : rows.length;
      const firstControl = state.query.trim() ? rows.length : rows.findIndex(row => !row.actor && row !== noMatch);
      const wide = width >= 86 && count > 0;
      const details = selected?.route !== undefined && visibleWidth(selected.label) + 2 > width
        ? wrap(selected.label) : selected?.detail ? wrap(selected.detail) : [];
      const height = Math.max(3, Math.min(21, (tui.terminal?.rows ?? 24) - (width < 60 ? 14 : 11) - details.length));
      const field = (s: string, size: number) => {
        const text = truncateToWidth(s, size - 1);
        return text + ' '.repeat(size - visibleWidth(text));
      };
      const table = (who: string, activity: string, mode: string, files: string, tools: string, auto: string) =>
        field(who, width - 59) + field(activity, 9) + field(mode, 19) + field(files, 13) + field(tools, 11) + auto;
      const start = Math.min(Math.max(0, state.row - Math.floor(height / 2)), Math.max(0, rows.length - height));
      const roster = rows.slice(start, start + height).flatMap((item, i) => {
        const active = start + i === state.row;
        let text = item.label;
        if (item.actor) {
          const status = `${item.drafts ? `${item.drafts} draft${item.drafts === 1 ? '' : 's'} · ` : ''}${item.mode}`;
          const space = Math.max(1, width - 4 - visibleWidth(status));
          const who = truncateToWidth(space < 24 ? item.name! : `${item.name} (${item.model})`, space);
          const activity = item.individuallyPaused ? 'Paused' : 'Active';
          text = wide && item.access ? table(`${item.name} (${item.model})`, activity, item.access.publishing, item.access.files, item.access.tools, item.access.auto)
            : item.access ? `${item.name} · ${activity} · ${status}` : who + ' '.repeat(Math.max(1, space - visibleWidth(who) + 2)) + status;
        }
        if (item.route !== undefined && visibleWidth(text) + 2 > width) {
          const leaf = item.leaf!.split(' › ').at(-1)!;
          const prefix = truncateToWidth(text.split(' › ')[0], Math.max(1, width - visibleWidth(leaf) - 7));
          text = `${prefix} … › ${leaf}`;
        }
        const line = clip(`${active ? '> ' : '  '}${text}`);
        return [...(start + i >= firstControl && (i === 0 || start + i === firstControl) ? [muted('Session controls')] : []),
          active ? theme.fg('accent', line) : line];
      });
      return [theme.fg('accent', clip(`Participants · ${count}/${maximum} · ${count ? 'Connected' : 'Disconnected'}`)),
        muted(state.query ? `Search: ${state.query}▏ · ${matches} matches` : 'Search: ▏ Participant, model, command or setting'),
        ...(wide && rows[start]?.actor ? [muted('  ' + table('Participant (model)', 'State', 'Publishing', 'Files', 'Tools', 'Auto'))] : []),
        ...roster, '',
        ...wrap(`${entries.filter(e => e.actor && !e.individuallyPaused).length} active · ${entries.filter(e => e.actor && e.individuallyPaused).length} paused · ${entries.reduce((sum, e) => sum + (e.drafts ?? 0), 0)} drafts · Main management: ${management ? 'On' : 'Off'}`),
        ...(count || management ? [muted(`Configuration: ${saved ? 'Saved' : 'Not saved'}`)] : []),
        ...details,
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
      else if (matchesKey(data, 'backspace') || /^[\p{L}\p{M}\p{N} ._\/\[\]-]+$/u.test(data)) {
        state.query = matchesKey(data, 'backspace') ? Array.from(state.query).slice(0, -1).join('') : (state.query + data).slice(0, 128);
        rows = filter();
        state.row = 0;
      } else if (item) {
        if (enter && item !== noMatch) return done(item);
        if (item.actor && matchesKey(data, 'ctrl+r')) return done({ ...item, shortcut: 'Rename' });
        if (item.actor && matchesKey(data, 'ctrl+d')) return done({ ...item, shortcut: 'Remove' });
        if (keys.matches(data, 'tui.select.up')) state.row = (state.row + rows.length - 1) % rows.length;
        if (keys.matches(data, 'tui.select.down')) state.row = (state.row + 1) % rows.length;
      }
      tui.requestRender();
    },
  }));
}
