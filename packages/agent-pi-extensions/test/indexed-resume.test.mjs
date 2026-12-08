import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readResumeIndex, registerIndexedResume } from '../extensions/indexed-resume.ts';

function instance(index) {
  const commands = new Map(), handlers = new Map();
  registerIndexedResume({ on: (name, callback) => handlers.set(name, callback), registerCommand: (name, api) => commands.set(name, api.handler) }, index);
  return { commands, handlers };
}

test('ordinary activity in an older window cannot undo a rename or clear', async t => {
  const root = await mkdtemp(join(tmpdir(), 'resume-title-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const index = join(root, 'resume-index.sqlite'), log = join(root, 'session.jsonl');
  await writeFile(log, '{}\n');
  const ctx = { sessionManager: { getSessionFile: () => log, getSessionName: () => 'Older title', getCwd: () => root } };
  const oldWindow = instance(index).handlers, otherWindow = instance(index).handlers;
  oldWindow.get('session_start')({}, ctx);
  assert.equal(readResumeIndex(index).rows[0].title, 'Older title');
  otherWindow.get('session_info_changed')({ name: 'New title' }, ctx);
  oldWindow.get('agent_settled')({}, ctx);
  assert.equal(readResumeIndex(index).rows[0].title, 'New title');
  otherWindow.get('session_info_changed')({ name: undefined }, ctx);
  oldWindow.get('agent_settled')({}, ctx);
  assert.equal(readResumeIndex(index).rows[0].title, '');
});

test('explicit indexing includes the active custom session directory and skips oversized headers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'resume-custom-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const index = join(root, 'resume-index.sqlite'), custom = join(root, 'custom-logs');
  await mkdir(custom);
  const log = join(custom, 'only-here.jsonl');
  await writeFile(log, JSON.stringify({ type: 'session', cwd: root }) + '\n' + 'x'.repeat(40000));
  await writeFile(join(custom, 'oversized.jsonl'), JSON.stringify({ type: 'session', cwd: root, filler: 'x'.repeat(20000) }) + '\n');
  const { commands } = instance(index);
  const notices = [];
  await commands.get('resume-index-add')('', { hasUI: true, sessionManager: { getCustomSessionDir: () => custom }, ui: {
    notify: (text, level) => notices.push([text, level]),
    custom: factory => new Promise(done => factory({ requestRender() {} }, {}, { matches: () => false }, done)),
  } });
  assert.deepEqual(readResumeIndex(index).rows.map(row => row.path), [log]);
  assert.match(notices.at(-1)[0], /Checked 2 session headers\. 1 readable/);
});
