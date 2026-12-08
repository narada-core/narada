import assert from 'node:assert/strict';
import test from 'node:test';
import register from '../extensions/turn-duration.ts';

test('turn status separates uncached input, cache reads, and output, then resets', () => {
  const handlers = new Map();
  const entries = [];
  const renderers = new Map();
  register({
    on: (event, fn) => handlers.set(event, fn),
    registerEntryRenderer: (type, render) => renderers.set(type, render),
    appendEntry: (type, data) => entries.push({ customType: type, data }),
  });
  let working;
  const theme = { fg: (_, text) => text };
  const ctx = { mode: 'tui', hasUI: true, ui: { setWorkingMessage: text => { working = text; } } };
  const render = entry => renderers.get(entry.customType)(entry, {}, theme).render(120)[0];
  const end = (input, output, cacheRead, cacheWrite) => handlers.get('message_end')({
    message: { role: 'assistant', stopReason: 'stop', usage: { input, output, cacheRead, cacheWrite } },
  });
  handlers.get('agent_start')({}, ctx);
  assert.match(working, /^Working · Turn elapsed: \d+:\d+$/);
  end(30, 4, 10, 2);
  end(5, 6, 3, 0);
  assert.match(working, /Tokens: 37 uncached in \/ 13 cached in \/ 10 out$/);
  handlers.get('agent_settled')({}, ctx);
  assert.match(render(entries[0]), /Tokens: 37 uncached in \/ 13 cached in \/ 10 out$/);
  assert.equal(working, undefined);
  handlers.get('agent_start')({}, ctx);
  assert.match(working, /^Working · Turn elapsed: \d+:\d+$/);
  handlers.get('agent_settled')({}, ctx);
  assert.match(render(entries[1]), /^Turn duration: \d+:\d+$/);
  handlers.get('session_shutdown')({}, ctx);
  assert.equal(entries.length, 2);
  assert.match(render(entries[0]), /Tokens: 37 uncached in \/ 13 cached in \/ 10 out$/);
});
