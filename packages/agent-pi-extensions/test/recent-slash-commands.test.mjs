import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import register, { rankSlashCommands, trackSubmissions } from '../extensions/recent-slash-commands.ts';

const items = ['settings', 'session', 'snippet', 'share'].map(value => ({ value, label: value }));
const options = { force: false, signal: new AbortController().signal };

function open(path) {
  let start, factory, wrap;
  register({ registerCommand() {}, getCommands: () => [{ name: 'snippet' }], on(name, handler) { assert.equal(name, 'session_start'); start = handler; } }, path, false);
  const editor = {};
  start({}, { hasUI: true, mode: 'tui', ui: {
    getEditorComponent: () => () => editor,
    setEditorComponent: next => { factory = next; },
    addAutocompleteProvider: next => { wrap = next; },
    notify: text => assert.fail(text),
  } });
  assert.equal(factory(), editor);
  const provider = wrap({ getSuggestions: () => ({ items, prefix: '/s' }) });
  const list = async () => (await provider.getSuggestions(['/s'], 0, 2, options)).items.map(x => x.value);
  return { editor, list };
}

test('submitted commands preserve last-use order across extension instances', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-slash-rank-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'rank.sqlite');
  const { editor, list } = open(path);
  const submits = [];
  editor.onSubmit = function (text) { assert.equal(this, editor); submits.push(text); };
  assert.deepEqual(await list(), ['settings', 'session', 'snippet', 'share']);
  editor.onSubmit('/settings');
  editor.onSubmit('/snippet edit title');
  assert.deepEqual(await list(), ['snippet', 'settings', 'session', 'share']);
  editor.onSubmit('/settings');
  assert.deepEqual(await list(), ['settings', 'snippet', 'session', 'share']);
  assert.deepEqual(submits, ['/settings', '/snippet edit title', '/settings']);
  assert.equal(items[2].value, 'snippet');
  const second = open(path);
  assert.deepEqual(await second.list(), ['settings', 'snippet', 'session', 'share']);
  second.editor.onSubmit = () => {};
  second.editor.onSubmit('/session');
  editor.onSubmit('/share');
  assert.deepEqual(await open(path).list(), ['share', 'session', 'settings', 'snippet']);
});

test('editor submission filters recall without filtering ranking or restoration', async () => {
  const submitted = [], recalled = [], ranked = [];
  const editor = trackSubmissions({ addToHistory(text) { recalled.push(text); } }, name => ranked.push(name));
  editor.onSubmit = async function (text) {
    submitted.push(text);
    this.addToHistory(text.trim());
  };
  const repeat = '/repeat 3   first\n  second';
  const inputs = ['/snippet', '/prompt-history', '/repeat 0 invalid', repeat, '/third-party argument', 'plain prompt'];
  for (const text of inputs) await editor.onSubmit(text);
  assert.deepEqual(submitted, inputs);
  assert.deepEqual(recalled, [repeat, '/third-party argument', 'plain prompt']);
  assert.deepEqual(ranked, ['snippet', 'prompt-history', 'repeat', 'repeat', 'third-party']);
  editor.addToHistory('/snippet'); // a host history restore is not an editor submission
  assert.equal(recalled.at(-1), '/snippet');
});

test('busy follow-up applies recall policy and captures original repeat once', () => {
  const recalled = [], ranked = [], original = [];
  let text = '/snippet';
  const editor = trackSubmissions({
    getText: () => text,
    addToHistory: value => recalled.push(value),
    handleInput() { this.addToHistory(text.trim()); },
  }, name => ranked.push(name), key => key === 'follow-up', value => original.push(value));
  editor.handleInput('follow-up');
  text = '/repeat 2  text\n  next line  ';
  editor.handleInput('follow-up');
  assert.deepEqual(recalled, [text]);
  assert.deepEqual(original, [text]);
  assert.deepEqual(ranked, ['snippet', 'repeat']);
});

test('repeat-history inserts an exact branch record without sending it', async () => {
  let run, draft;
  register({ registerCommand(name, options) { assert.equal(name, 'repeat-history'); run = options.handler; }, on() {} }, 'unused', false);
  const text = '/repeat 3  first\n  second  ';
  await run('SECOND', {
    hasUI: true, sessionManager: { getBranch: () => [
      { type: 'custom', customType: 'narada:repeat-recall-v1', data: { text } },
      { type: 'custom', customType: 'narada:repeat-recall-v1', data: { text } },
      { type: 'message', message: { role: 'user', content: 'second\nIteration 1' } },
    ] }, ui: { select: async (_, labels) => { assert.equal(labels.length, 1); return labels[0]; }, setEditorText: value => { draft = value; } },
  });
  assert.equal(draft, text);
});

test('indexed resume keeps only its public command in slash autocomplete', async () => {
  const matches = [{ value: 'resume' }, { value: 'narada-resume-indexed' }, { value: 'resume-index-add' }];
  const provider = rankSlashCommands({ getSuggestions: () => ({ prefix: '/res', items: matches }) }, () => new Map(), true);
  assert.deepEqual((await provider.getSuggestions(['/res'], 0, 4, options)).items.map(item => item.value), ['resume', 'resume-index-add']);
  assert.equal(matches.length, 3);
});

test('match class takes priority over last use for slash commands', async () => {
  const names = ['compact-output', 'scoped-models', 'model', 'models', 'show-more'];
  const matches = names.map(value => ({ value, label: value }));
  const recent = new Map([['models', 1], ['scoped-models', 2], ['show-more', 3], ['compact-output', 4]]);
  const provider = rankSlashCommands({ getSuggestions: ([prefix]) => ({ prefix, items: matches }) }, () => recent);
  const list = async prefix => (await provider.getSuggestions([prefix], 0, prefix.length, options)).items.map(x => x.value);
  assert.deepEqual(await list('/mo'), ['models', 'model', 'show-more', 'scoped-models', 'compact-output']);
  assert.equal((await list('/MODEL'))[0], 'model');
  assert.deepEqual(await list('/'), ['compact-output', 'show-more', 'scoped-models', 'models', 'model']);
});

test('argument and forced path completion are unchanged', async () => {
  const result = { items, prefix: '/s' };
  const provider = rankSlashCommands({ getSuggestions: () => result, applyCompletion: (...args) => args, shouldTriggerFileCompletion: () => false }, () => new Map([['snippet', 1]]));
  assert.equal(await provider.getSuggestions(['/s'], 0, 2, { ...options, force: true }), result);
  assert.equal(await provider.getSuggestions(['/snippet s'], 0, 10, options), result);
  assert.equal(provider.shouldTriggerFileCompletion([], 0, 0), false);
  assert.deepEqual(provider.applyCompletion([], 0, 2, items[0], '/s'), [[], 0, 2, items[0], '/s']);
});
