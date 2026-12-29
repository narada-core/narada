import assert from 'node:assert/strict';
import { test } from 'node:test';
import register from '../extensions/tool-view.ts';

const { lsRenderers } = await import(new URL('./core/tools/renderers/ls.js', import.meta.resolve('@earendil-works/pi-coding-agent')));

function setup(commands = []) {
  const handlers = {}, changes = [], statuses = [];
  let renderer, input, expanded = false;
  const theme = { fg: (_, text) => text, bg: (_, text) => text, bold: text => text };
  const ctx = { hasUI: true, mode: 'tui', ui: {
    theme, getToolsExpanded: () => expanded,
    setToolsExpanded(value) { changes.push(value); expanded = value; },
    setStatus(_, value) { statuses.push(value); },
    onTerminalInput(handler) { input = handler; return () => { input = undefined; }; },
  } };
  register({
    on(event, handler) { handlers[event] = handler; },
    registerToolRenderer(resolve) { renderer = resolve; },
    getCommands: () => commands,
    getAllTools: () => [{ name: 'ls', sourceInfo: { source: 'builtin' } }, { name: 'read', sourceInfo: { source: 'extension' } }],
  });
  return { theme, changes, statuses, key: data => input?.(data), resolve: name => renderer(name, () => lsRenderers),
    start: () => handlers.session_start({}, ctx), stop: () => handlers.session_shutdown({}, ctx) };
}

test('F8 changes existing Pi call and result displays, not tool results or extension tools', async () => {
  const h = setup();
  assert.equal(h.resolve('read'), lsRenderers);
  assert.equal(h.resolve('manage_participants'), lsRenderers);
  const ls = h.resolve('ls');
  assert.equal(ls.renderShell, 'self');
  const ctx = { cwd: process.cwd(), state: {}, outputPad: 1 };
  const result = Object.freeze({ content: [{ type: 'text', text: 'sample.txt' }] });
  const call = ls.renderCall({ path: '.' }, h.theme, ctx);
  const body = ls.renderResult(result, { expanded: false }, h.theme, ctx);
  const next = () => assert.deepEqual(h.key('\x1b[19~'), { consume: true });
  await h.start();
  assert.equal(h.statuses.at(-1), 'Tool view: hide · shells hidden · F8: compact');
  assert.equal(h.key('a'), undefined);
  assert.deepEqual(call.render(50), []);
  assert.deepEqual(body.render(50), []);
  next();
  assert.match(call.render(50).join(''), /ls/);
  assert.match(body.render(50).join(''), /sample.txt/);
  next();
  assert.equal(call.render(50).length, 1);
  assert.deepEqual(body.render(50), []);
  next();
  assert.match(h.statuses.at(-1), /model-visible/);
  assert.match(body.render(50).join(''), /sample.txt/);
  next();
  assert.match(h.statuses.at(-1), /full-output · shells expanded/);
  const updated = ls.renderResult(result, { expanded: true }, h.theme, { ...ctx, lastComponent: body });
  updated.invalidate();
  assert.match(updated.render(50).join(''), /sample.txt/);
  next();
  assert.deepEqual(h.changes, [true, false]);
  assert.deepEqual(updated.render(50), []);
  assert.equal(result.content[0].text, 'sample.txt');
  await h.stop();
  assert.equal(h.key('\x1b[19~'), undefined);
  assert.equal(h.statuses.at(-1), undefined);
});

test('the installed MCP extension keeps its own keys, footer and renderers', async () => {
  const h = setup([{ name: 'narada-identity' }]);
  await h.start();
  assert.equal(h.resolve('ls'), lsRenderers);
  assert.equal(h.key('\x1b[19~'), undefined);
  await h.stop();
  assert.deepEqual(h.statuses, []);
});
