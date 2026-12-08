import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import register from '../extensions/session-bookmarks.ts';

test('bookmark picker filters, shows details and help, renames, resumes, and removes without changing the log', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-bookmarks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, 'test.jsonl');
  await writeFile(log, 'log content');
  const commands = new Map(), screens = [], opened = [];
  const callbacks = [];
  let rename = 'New bookmark label';
  register({ registerCommand(name, api) { commands.set(name, api.handler); } }, join(root, 'bookmarks.sqlite'));
  const ctx = { hasUI: true, sessionManager: { getSessionFile: () => log, getSessionName: () => 'Original session title', getCwd: () => root },
    switchSession: async path => { opened.push(path); return { cancelled: false }; }, ui: {
      notify(text, level) { assert.notEqual(level, 'warning', text); },
      input: async () => rename, confirm: async (_, detail) => { assert.match(detail, /will not be deleted/); return true; },
      custom: factory => {
        let choice;
        const frame = factory({ requestRender() {} }, { fg: (_, s) => s }, { matches: (data, action) => ({ 'tui.select.confirm': '\r', 'tui.select.cancel': '\x1b' })[action] === data }, value => { choice = value; });
        const run = callbacks.shift();
        assert.ok(run, 'unexpected picker reopen');
        run(frame, () => frame.render(140).join('\n'));
        const lines = frame.render(140);
        assert.equal(lines[0], '─'.repeat(140));
        assert.equal(lines.at(-1), '─'.repeat(140));
        screens.push(lines.join('\n'));
        return choice;
      },
    },
  };
  callbacks.push(frame => frame.handleInput('\t'), (frame, screen) => { assert.match(screen(), /New bookmark label/); frame.handleInput('\x1b'); });
  await commands.get('session-bookmarks')('', ctx);
  assert.deepEqual([...commands.keys()], ['session-bookmarks']);
  rename = 'Renamed bookmark';
  callbacks.push((frame, screen) => {
    frame.handleInput('xyz'); assert.match(screen(), /No matches/);
    for (let i = 0; i < 3; i++) frame.handleInput('\x7f');
    frame.handleInput('\x10'); assert.match(screen(), /Session log:/);
    frame.handleInput('\x1b'); frame.handleInput('\x1bOP'); assert.match(screen(), /Session bookmarks help/);
    frame.handleInput('\x1b'); frame.handleInput('\x12');
  }, (frame, screen) => { assert.match(screen(), /Renamed bookmark/); frame.handleInput('\r'); });
  await commands.get('session-bookmarks')('', ctx);
  assert.deepEqual(opened, [log]);
  callbacks.push(frame => frame.handleInput('\x04'), (frame, screen) => { assert.match(screen(), /No session bookmarks/); frame.handleInput('\x1b'); });
  await commands.get('session-bookmarks')('', ctx);
  assert.equal(callbacks.length, 0);
  assert.equal(await readFile(log, 'utf8'), 'log content');
  assert.equal(ctx.sessionManager.getSessionName(), 'Original session title');
});
