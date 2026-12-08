import assert from 'node:assert/strict';
import test from 'node:test';
import register from '../extensions/prompt-history.ts';

test('prompt history searches all lines and inserts exact text without sending', async () => {
  let run;
  let draft = 'existing draft';
  const message = (role, text) => ({ type: 'message', message: { role, content: [{ type: 'text', text }] } });
  const original = 'older prompt\n  its Target phrase\n';
  let input = ['TARGET', ' ', 'phrase', '\r'];
  register({ registerCommand(name, options) { assert.equal(name, 'prompt-history'); run = options.handler; } });
  const ctx = { hasUI: true, sessionManager: { getBranch: () => [message('user', original), message('assistant', 'Target phrase'), message('user', 'newer prompt'), message('user', original)] }, ui: {
    getEditorText: () => draft,
    setEditorText: value => { draft = value; },
    notify: (_message, level) => assert.notEqual(level, 'error'),
    custom: factory => {
      let result;
      const tui = { terminal: { rows: 24 }, requestRender() {} };
      const keys = { matches: (data, action) => ({ 'tui.select.confirm': '\r', 'tui.select.cancel': '\x1b' })[action] === data };
      const picker = factory(tui, { fg: (_, text) => text }, keys, value => { result = value; });
      const rows = picker.render(100);
      assert.match(rows.join('\n'), /newer prompt/);
      assert.equal(rows.filter(row => row.includes('older prompt')).length, 1);
      assert.match(rows[2], /older prompt/);
      for (const key of input) picker.handleInput(key);
      return result;
    },
  } };
  await run('', ctx);
  assert.equal(draft, `existing draft\n\n${original}`);
  input = ['no match', '\r', '\x1b'];
  await run('', ctx);
  assert.equal(draft, `existing draft\n\n${original}`);
});
