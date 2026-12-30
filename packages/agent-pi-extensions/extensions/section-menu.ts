import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export const loadTui = () => import(pathToFileURL(
  createRequire(import.meta.resolve('@earendil-works/pi-coding-agent')).resolve('@earendil-works/pi-tui')).href);

type UI = ExtensionContext['ui'];
type TextTools = { truncateToWidth(text: string, width: number): string; visibleWidth(text: string): number };
export type MenuRow = {
  label: string;
  value?: string;
  section?: string;
  detail?: string;
  status?: 'active' | 'paused' | 'attention' | 'complete';
};
const marks = { active: ['●', 'success'], paused: ['○', 'muted'], attention: ['!', 'warning'], complete: ['✓', 'muted'] } as const;

// One index per action. Headings and details only exist in the rendered lines.
export function renderSections(rows: MenuRow[], selected: number, width: number, height: number, theme: UI['theme'], tools: TextTools) {
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
  const clip = (s: string) => tools.truncateToWidth(clean(s), width);
  const muted = (s: string) => theme.fg('muted', clip(s));
  if (!rows[selected]) return [];
  const blocks = new Map<number, string[]>();
  const block = (i: number) => {
    const cached = blocks.get(i);
    if (cached) return cached;
    const item = rows[i], active = i === selected;
    const mark = item.status && marks[item.status];
    const prefix = active ? '→ ' : '  ';
    const label = clean(prefix + (mark ? mark[0] + ' ' : '') + item.label);
    const text = tools.truncateToWidth(label, width);
    let line = active ? theme.fg('accent', text) : text;
    if (mark && text.startsWith(prefix + mark[0])) {
      const color = (s: string) => active ? theme.fg('accent', s) : s;
      line = color(prefix) + theme.fg(mark[1], mark[0]) + color(text.slice(prefix.length + 1));
    }
    const lines = [line];
    if (item.detail) {
      const suffix = clean(' · ' + item.detail);
      if (tools.visibleWidth(label + suffix) <= width) lines[0] += theme.fg('muted', suffix);
      else lines.push(muted((mark ? '    ' : '  ') + item.detail));
    }
    blocks.set(i, lines);
    return lines;
  };
  const header = (i: number) => {
    const section = rows[i].section;
    if (section === undefined) return [];
    const title = section ? `── ${section} ` : '';
    return [muted(title + '─'.repeat(Math.max(0, width - tools.visibleWidth(title))))];
  };
  // Grow around the selected action in complete blocks, including its section title.
  const cost = (i: number, neighbor?: number) => {
    if (!rows[i]) return Infinity;
    const heading = rows[i].section !== undefined && rows[i].section !== (neighbor === undefined ? undefined : rows[neighbor].section);
    return block(i).length + Number(heading);
  };
  let first = selected, last = selected;
  let used = cost(selected);
  if (used > height) return block(selected).slice(0, Math.max(1, height));
  while (used < height) {
    const previous = cost(first - 1, first);
    const next = cost(last + 1, last);
    if (used + previous <= height && (selected - first <= last - selected || used + next > height)) { first--; used += previous; }
    else if (used + next <= height) { last++; used += next; }
    else break;
  }
  const lines: string[] = [];
  for (let i = first; i <= last; i++) {
    if (i === first || rows[i].section !== rows[i - 1].section) lines.push(...header(i));
    lines.push(...block(i));
  }
  return lines;
}

export async function sectionMenu(ui: UI, title: string, rows: MenuRow[]) {
  if (!rows.length) return;
  const values = rows.map(row => row.value ?? row.label);
  if (!ui.custom || !ui.onTerminalInput) return ui.select(title, values);
  const tools = await loadTui();
  let selected = 0;
  return ui.custom<string | undefined>((tui, theme, keys, done) => ({
    invalidate() {},
    render(width) {
      const heading = title.split('\n').map((line, i) => theme.fg(i ? 'muted' : 'accent', tools.truncateToWidth(line, width)));
      const height = Math.max(1, Math.min(24, tui.terminal.rows - heading.length - 4));
      const footer = `↑ ↓ Select · Enter Open · Esc Back · ${selected + 1}/${rows.length}`;
      return [...heading, '', ...renderSections(rows, selected, width, height, theme, tools), '', theme.fg('muted', tools.truncateToWidth(footer, width))];
    },
    handleInput(data) {
      if (keys.matches(data, 'tui.select.cancel')) return done(undefined);
      if (keys.matches(data, 'tui.select.confirm') || data === '\n') return done(values[selected]);
      if (keys.matches(data, 'tui.select.up')) selected = (selected + rows.length - 1) % rows.length;
      else if (keys.matches(data, 'tui.select.down')) selected = (selected + 1) % rows.length;
      else return;
      tui.requestRender();
    },
  }));
}
