import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerSnippets } from '../extensions/snippet.ts';
const texts = async path => Object.fromEntries(Object.entries(JSON.parse(await readFile(path, 'utf8')).snippets).map(([name, snippet]) => [name, snippet.text]));

test('snippet preserves the exact name and body across CRUD and both insertion forms', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-snippet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'snippets.json');
  let run, draft = '', text = 'first\n  second\n', accept = false;
  let listAction = ['\r'];
  let checkHelp = false;
  const notices = [];
  registerSnippets({ registerCommand(name, options) { assert.equal(name, 'snippet'); run = options.handler; } }, path);
  const ctx = { hasUI: true, ui: {
    notify: (msg, level) => notices.push([msg, level]),
    editor: async title => { assert.match(title, /"structured-1"/); return text; },
    getEditorText: () => draft, setEditorText: value => { draft = value; },
    custom: async factory => new Promise(resolve => {
      const picker = factory({ requestRender() {} }, { fg: (_, text) => text }, { matches: (key, action) => (key === '\r' && action === 'tui.select.confirm') || (key === '\x1b' && action === 'tui.select.cancel') }, resolve);
      assert.match(picker.render(100).join('\n'), /Ctrl\+E: edit/);
      if (checkHelp) {
        assert.match(picker.render(100).join('\n'), /F1: help/);
        picker.handleInput('\x1bOP');
        assert.match(picker.render(100).join('\n'), /Snippet help/);
        picker.handleInput('\x1b');
        assert.match(picker.render(100).join('\n'), /Select a snippet/);
      }
      const key = listAction.shift();
      assert.ok(key, 'picker reopened unexpectedly');
      picker.handleInput(key);
    }), input: async (_, oldName) => { assert.equal(oldName, 'structured-1'); return 'handoff'; }, confirm: async () => accept,
  } };
  await run('add structured-1', ctx);
  const id = JSON.parse(await readFile(path, 'utf8')).snippets['structured-1'].id;
  assert.deepEqual(await texts(path), { 'structured-1': text });
  await run('insert structured-1', ctx);
  assert.equal(draft, text);
  draft = 'existing';
  await run('structured-1', ctx);
  assert.equal(draft, `existing\n\n${text}`);
  text = 'edited\ntext';
  listAction = ['\x05', '\x1b'];
  await run('list', ctx);
  assert.equal(draft, 'existing\n\nfirst\n  second\n');
  assert.deepEqual(await texts(path), { 'structured-1': text });
  listAction = ['\x12', '\x1b'];
  await run('list', ctx);
  listAction = ['\r'];
  assert.equal(JSON.parse(await readFile(path, 'utf8')).snippets.handoff.id, id);
  assert.deepEqual(await texts(path), { handoff: text });
  draft = '';
  checkHelp = true;
  await run('', ctx);
  checkHelp = false;
  assert.equal(draft, text);
  await run('delete handoff', ctx);
  assert.deepEqual(await texts(path), { handoff: text });
  const longName = 'formulate Deutsch-Popperian Conjecture';
  await run(`clone handoff "${longName}"`, ctx);
  await run(`rename "${longName}" "list"`, ctx);
  draft = '';
  await run('"list"', ctx);
  assert.equal(draft, text);
  await run('rename "list" "Bad\\nName"', ctx);
  assert.match(notices.pop()[0], /Invalid name/);
  await run('rename "list" "unfinished', ctx);
  assert.match(notices.pop()[0], /double quotes/);
  accept = true;
  await run('delete "list"', ctx);
  await run('delete handoff', ctx);
  assert.deepEqual(await texts(path), {});
  assert.equal(notices.some(([, level]) => level === 'error'), false);
});
