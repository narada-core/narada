import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTui, renderSections, sectionMenu } from '../extensions/section-menu.ts';
import { schedulerMenu } from '../extensions/scheduler-menu.ts';
import { pickSequence, storeSequence } from '../extensions/repeat-library.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const theme = { fg: (_, text) => text };
function terminal(check) {
  return { onTerminalInput() {}, custom(build) {
    let result;
    const list = build({ terminal: { rows: 32 }, requestRender() {} }, theme,
      { matches: (data, action) => action === `tui.select.${data}` }, value => { result = value; });
    check(list, () => list.render(90).join('\n'));
    return result;
  } };
}

test('scheduler separates actions, timing and status without selectable headings', async () => {
  const jobs = [{ name: 'Active', next: Date.now() + 3600000 }, { name: 'Paused', paused: true },
    { name: 'Late', missed: 1 }, { name: 'Done' }].map(job => ({ ...job, timing: { kind: 'interval', minutes: 30 } }));
  const ui = terminal((list, screen) => {
    assert.match(screen(), /→ Add scheduled prompt\n  ! Review missed runs/);
    assert.match(screen(), /── Scheduled prompts ─+\n  ● 1. Active · Next .* · Every 30 min/);
    assert.match(screen(), /○ 2. Paused · Paused · Every 30 min/);
    assert.match(screen(), /! 3. Late · Review · Missed/);
    assert.match(screen(), /✓ 4. Done · Complete · Every 30 min\n── Management/);
    assert.match(list.render(40).join('\n'), /● 1. Active\n    Next /);
    list.handleInput('down'); list.handleInput('down');
    assert.match(screen(), /→ ● 1. Active/);
    for (let i = 0; i < 4; i++) list.handleInput('down');
    assert.match(screen(), /→ Execution history/);
    list.handleInput('cancel');
  });
  await schedulerMenu(ui, { jobs }, () => true, () => true);
});

test('saved sequence detail is not a separate action', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  storeSequence(dir, { id: randomUUID(), name: 'Audit', plan: { prompts: ['review', 'fix'], total: 6, compactEvery: 2, notify: true } });
  const ui = terminal((list, screen) => {
    assert.match(screen(), /── Sequences ─+\n→ 1. Audit · 2 prompts × 3 cycles · Compact every 2 · Notify\n─+\n  Close/);
    list.handleInput('down');
    assert.match(screen(), /→ Close/);
    list.handleInput('confirm');
  });
  assert.equal(await pickSequence({ ui }, dir, 200), undefined);
});

test('use one line at the exact display width and wrap only the muted detail below it', async () => {
  const tools = await loadTui();
  const rows = [{ label: '一二', detail: 'Daily', status: 'active' }, { label: 'Close' }];
  const width = tools.visibleWidth('→ ● 一二 · Daily');
  const style = { fg: (color, s) => color === 'muted' ? `[${s}]` : s };
  const render = w => renderSections(rows, 0, w, 2, style, tools);
  assert.deepEqual(render(width), ['→ ● 一二[ · Daily]', '  Close']);
  assert.deepEqual(render(width - 1), ['→ ● 一二', '[    Daily]']);
});

test('short, narrow terminals keep the active action visible; navigation returns the original value', async () => {
  const tools = await loadTui();
  const rows = Array.from({ length: 30 }, (_, i) => ({ section: i < 20 ? 'Schedules' : 'Other',
    label: `Item ${i} 一二三四五`, detail: 'Long detail'.repeat(10), value: String(i), status: 'active' }));
  for (const height of [1, 2, 3, 6, 12]) for (let i = 0; i < rows.length; i++) {
    const lines = renderSections(rows, i, 17, height, theme, tools);
    assert.ok(lines.length <= height && lines.every(line => tools.visibleWidth(line) <= 17));
    assert.ok(lines.some(line => line.startsWith(`→ ● Item ${i} `)));
  }
  const ui = terminal(list => { list.handleInput('up'); list.handleInput('confirm'); });
  assert.equal(await sectionMenu(ui, 'Test', rows), '29');
});
