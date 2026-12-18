// Windows: node test/pi-conpty-probe.mjs <Pi 1.8 dist/cli.js> <directory with node-pty and @xterm/headless installed>
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const [cli, dependencies, probeMode] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(cli && dependencies, 'Provide Pi dist/cli.js and the directory containing the probe dependencies.');
const require = createRequire(join(resolve(dependencies), 'package.json'));
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');
const workspace = await mkdtemp(join(tmpdir(), 'pi-conpty-'));
const agentDir = join(workspace, 'agent');
const resume = probeMode === '--resume';
const parallelWatch = probeMode === '--watch-parallel';
const watch = probeMode === '--watch' || parallelWatch;
const sessionDir = join(agentDir, 'sessions', `--${workspace.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
const trace = join(workspace, 'session-reads.txt');
const prompt = 'probe recall sentinel';
let requests = 0, reviews = 0, repeatBody;
const reviewBodies = [];
let releaseMock;
const mockGate = new Promise(resolve => { releaseMock = resolve; });
let proc, exited, terminal, output;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk.toString();
  if (probeMode === '--repeat' || probeMode === '--compact') repeatBody = JSON.parse(body);
  const reviewer = watch && JSON.parse(body).model === 'reviewer';
  if (reviewer) { reviews++; reviewBodies.push(JSON.parse(body)); } else requests++;
  const text = reviewer ? '{"kind":"flag","quote":"I pushed the commit."}' : watch ? 'I pushed the commit.' : 'Mock response complete';
  await mockGate;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [[{ role: 'assistant', content: text }, null], [{}, 'stop']]) {
    res.write(`data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe', choices: [], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 } })}\n\n`);
  res.end('data: [DONE]\n\n');
});
const screen = () => {
  const b = terminal.buffer.active;
  return Array.from({ length: terminal.rows }, (_, row) => b.getLine(b.viewportY + row)?.translateToString(true) ?? '');
};
const editorLine = () => {
  const rows = screen();
  const bottomBorder = rows.findLastIndex(row => /^─{10,}$/.test(row));
  return rows[bottomBorder - 1] ?? '';
};
async function waitFor(description, predicate) {
  const until = Date.now() + 18000;
  while (Date.now() < until && !exited) {
    if (predicate(screen())) return;
    await sleep(35);
  }
  throw new Error(`Expected ${description}; exit=${JSON.stringify(exited)}\n${screen().join('\n')}`);
}
function write(text) { proc.write(text); }
async function stop() {
  if (!proc) return;
  if (!exited) {
    proc.kill();
    for (let n = 0; n < 100 && !exited; n++) await sleep(30);
  }
  // ConPTY can acknowledge termination later; do not remove an open profile.
  assert.ok(exited, 'Pi did not exit after terminating the owned pseudoterminal');
  output.dispose(); terminal.dispose(); proc = undefined;
}
async function start(indexedResume = false) {
  terminal = new Terminal({ cols: 110, rows: 32, allowProposedApi: true });
  exited = undefined;
  const extensions = [...(['--repeat', '--compact'].includes(probeMode) ? ['repeat-turns.ts'] : []), 'snippet.ts', 'recent-slash-commands.ts', 'turn-duration.ts', ...(watch ? ['turn-watcher.ts'] : [])].flatMap(name => ['-e',
    indexedResume && name === 'recent-slash-commands.ts' ? join(workspace, 'indexed-resume-probe.ts') : fileURLToPath(new URL(`../extensions/${name}`, import.meta.url))]);
  const allowed = ['SystemRoot', 'WINDIR', 'ComSpec', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.some(name => name.toLowerCase() === key.toLowerCase())));
  const probeArgs = resume ? ['--import', pathToFileURL(fileURLToPath(new URL('./session-io-trace.mjs', import.meta.url))).href] : [];
  const sessionArgs = resume ? ['--session-dir', sessionDir] : [];
  proc = pty.spawn(process.execPath, [...probeArgs, resolve(cli), '--no-session', ...sessionArgs, '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--model', 'local/probe', ...extensions], {
    name: 'xterm-256color', cols: 110, rows: 32, cwd: workspace,
    env: { ...env, CI: '1', TERM: 'xterm-256color', PI_CODING_AGENT_DIR: agentDir,
      ...(resume ? { PI_PROBE_SESSION_TRACE: trace } : {}), },
  });
  proc.onExit(event => { exited = event; });
  output = proc.onData(data => terminal.write(data));
  // Reply to cursor queries issued for terminal capability detection.
  terminal.onData(data => { if (!exited) write(data); });
  await waitFor('Pi model footer', rows => rows.some(row => /\(auto\).*\bprobe\s*$/i.test(row)));
}
async function slashS() {
  write('/');
  await waitFor('slash completion menu', rows => rows.some(row => /settings\b.*Open settings menu/i.test(row)));
  write('s');
  await waitFor('snippet ahead of settings after typing /s', rows => {
    const snippet = rows.findIndex(row => /\bsnippet\b.*Browse and manage/i.test(row));
    const settings = rows.findIndex(row => /\bsettings\b.*Open settings menu/i.test(row));
    return snippet >= 0 && settings > snippet && rows.some(row => row.trim() === '/s');
  });
  console.log('PASS: /s ranks snippet above settings');
}
try {
  await mkdir(agentDir);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local', models: [{ id: 'probe' }, ...(watch ? [{ id: 'reviewer' }] : [])] } } }));
  if (resume) {
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(agentDir, 'keybindings.json'), JSON.stringify({ 'app.session.resume': 'f6' }));
    const header = JSON.stringify({ type: 'session', version: 3, id: 'resume-fixture', timestamp: new Date().toISOString(), cwd: workspace });
    const message = JSON.stringify({ type: 'message', id: 'first', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'Native resume fixture ' + 'x'.repeat(32768), timestamp: Date.now() } });
    const selectedLog = join(sessionDir, '2026-01-01T00-00-00-000Z_resume-fixture.jsonl');
    const otherLog = join(sessionDir, '2026-01-01T00-00-01-000Z_other-fixture-b.jsonl');
    await writeFile(selectedLog, `${header}\n${message}\n`);
    await writeFile(otherLog, `${header.replace('resume-fixture', 'other-fixture-b')}\n${message.replace('Native resume fixture', 'Other fixture')}\n`);
    const recentPath = fileURLToPath(new URL('../extensions/recent-slash-commands.ts', import.meta.url)).replaceAll('\\', '/');
    await writeFile(join(workspace, 'indexed-resume-probe.ts'), `import register from ${JSON.stringify(recentPath)};\nexport default pi => register(pi, undefined, true);\n`);
    await start(true);
    const opened = rows => rows.some(row => row.includes('No indexed sessions.'));
    const check = async (label, input, isOpen = opened) => {
      await writeFile(trace, '');
      write(input);
      await waitFor(`${label}: indexed picker`, isOpen);
      write('\x1b');
      await waitFor(`${label}: indexed picker dismissed`, rows => !isOpen(rows));
      assert.equal(await readFile(trace, 'utf8'), '', `${label} opened a transcript`);
      console.log(`PASS: ${label} routes to the indexed picker without opening a transcript`);
    };
    await check('typed /resume, missing index', '/resume\r');
    await check('configured F6 resume shortcut', '\x1b[17~');
    await writeFile(join(agentDir, 'resume-index.sqlite'), 'not a database');
    await check('typed /resume, corrupt index', '/resume\r', rows => rows.some(row => row.includes('Session index unreadable.')));
    await rm(join(agentDir, 'resume-index.sqlite'));
    write('/resume-index-add\r');
    await waitFor('explicit repair completes', rows => rows.some(row => row.includes('Checked 2 session headers')));
    await check('typed /resume after repair', '/resume\r', rows => rows.some(row => /Session \d{4}-\d{2}-\d{2} · -fixture/.test(row)) && rows.some(row => /Session \d{4}-\d{2}-\d{2} · ixture-b/.test(row)));
    const db = new DatabaseSync(join(agentDir, 'resume-index.sqlite'));
    db.exec('DELETE FROM sessions_v1');
    const insert = db.prepare('INSERT INTO sessions_v1 VALUES (?, ?, ?, ?, ?)');
    insert.run(selectedLog, workspace, 'Indexed target', 'local preview', Date.UTC(2026, 0, 2, 12, 34));
    insert.run(otherLog, join(workspace, 'other-workspace'), 'Indexed other', 'remote preview', Date.UTC(2026, 0, 1));
    db.close();
    const indexed = rows => rows.some(row => row.includes('Indexed target'));
    await check('typed /resume, healthy index', '/resume\r', indexed);
    await writeFile(trace, '');
    write('/resume\r');
    await waitFor('title and secondary metadata in workspace scope', rows => {
      const title = rows.findIndex(row => row.includes('Indexed target'));
      return title >= 0 && rows[title + 1]?.includes('2026-01-02 12:34') && !rows.some(row => row.includes('Indexed other'));
    });
    write('remote preview');
    await waitFor('inline query shows no matches in current workspace', rows => rows.some(row => row.includes('No matches.')));
    write('\t');
    await waitFor('scope switches and the same query finds the remote session', rows => rows.some(row => row.includes('All indexed sessions')) && rows.some(row => row.includes('Search: remote preview')) && rows.some(row => row.includes('Indexed other')) && !indexed(rows));
    write('\x15');
    await waitFor('clear search restores the indexed rows', indexed);
    assert.equal(await readFile(trace, 'utf8'), '', 'browsing and filtering opened a transcript');
    write('\r');
    await waitFor('selected transcript loads', rows => rows.some(row => row.includes('Resumed session')) && !indexed(rows));
    const reads = await readFile(trace, 'utf8');
    assert.match(reads, /resume-fixture\.jsonl/);
    assert.doesNotMatch(reads, /other-fixture-b\.jsonl/);
    console.log('PASS: selecting a result opens only the selected session log');
    await stop();
    await start();
    const nativePicker = rows => rows.some(row => row.includes('Native resume fixture'));
    for (const [label, input] of [['typed /resume', '/resume\r'], ['configured F6 resume shortcut', '\x1b[17~']]) {
      await writeFile(trace, '');
      write(input);
      await waitFor(`${label}: native picker shows transcript preview`, nativePicker);
      assert.match(await readFile(trace, 'utf8'), /createReadStream .*resume-fixture\.jsonl/);
      write('\x1b');
      await waitFor(`${label}: native picker dismissed`, rows => !nativePicker(rows));
      console.log(`PASS: ${label} opens the built-in picker with the default extensions loaded`);
    }
  } else if (probeMode === '--compact') {
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
    await start();
    write('Initial request\r');
    await waitFor('active request', () => requests === 1);
    write('/compact Keep test details\x11');
    await waitFor('queued command', rows => rows.some(row => row.includes('Compaction queued')));
    assert.equal(requests, 1);
    releaseMock();
    await waitFor('compaction request', () => requests === 2);
    const messages = JSON.stringify(repeatBody.messages);
    assert.match(messages, /Keep test details/);
    assert.doesNotMatch(messages, /\/compact Keep test details/);
    console.log('PASS: Ctrl+Q runs compaction with instructions instead of sending a user message');
  } else if (probeMode === '--repeat') {
    await start();
    const visible = text => waitFor(text, rows => rows.some(row => row.includes(text)));
    write('/repeat 20 ');
    await visible('--compact-every 5');
    write('\x1b[B'.repeat(3) + '\t');
    await visible('/repeat 20 --compact-every 5');
    write('\r');
    await visible('Prompt to repeat');
    write('Continue\r');
    await visible('/repeat 20 --compact-every 5 Continue');
    write('\x03');
    await waitFor('editor cleared', () => !editorLine().trim());
    write('/repeat\r');
    await visible('Number of iterations');
    write('1\r');
    await visible('--notify · Off');
    await visible('--compact-every · Increase count');
    write('\r');
    await visible('On · Ring once at the end');
    write('\r');
    await visible('--notify · On');
    write('\x1b[B\r');
    await visible('Number of iterations');
    write('2\r');
    await visible('After each iteration except the last');
    write('\x1b[B\r');
    await visible('--compact-every · Every 1 (1 scheduled)');
    write('\x1b[B'.repeat(2) + '\r');
    await visible('Prompt to repeat');
    write('Inspect the menu\r');
    await visible('/repeat 2 --notify --compact-every 1 Inspect the menu');
    assert.equal(requests, 0);
    write('\r');
    await waitFor('first repeat request', () => !!repeatBody);
    const user = repeatBody.messages.findLast(m => m.role === 'user');
    assert.match(JSON.stringify(user.content), /Inspect the menu.*Iteration 1 of 2/);
    assert.doesNotMatch(JSON.stringify(user.content), /--notify|--compact-every/);
    releaseMock();
    await waitFor('second iteration in a small session', () => requests === 2);
    assert.match(JSON.stringify(repeatBody.messages.at(-1)), /Iteration 2 of 2/);
    assert.doesNotMatch(screen().join('\n'), /Compaction failed|Nothing to compact/i);
    console.log('PASS: repeat menu submits the prompt and skips compaction for a small session');
  } else if (watch) {
    const mode = parallelWatch ? 'parallel' : 'one-off';
    await writeFile(join(agentDir, 'turn-watcher.json'), JSON.stringify({ enabled: true, provider: 'local', model: 'reviewer', mode }));
    await start();
    write('/turn-watcher\r');
    await waitFor('migrated watcher is inactive', rows => rows.some(row => /Git push evidence\s+Inactive/.test(row)));
    write('\r');
    await waitFor('review destination confirmation', rows => rows.some(row => row.includes('Activate Git push evidence')));
    write('\r');
    await waitFor('active watcher', rows => rows.some(row => /Git push evidence\s+Active/.test(row)));
    write('\x1b');
    await waitFor('watcher table closes', rows => !rows.some(row => row.includes('toggle for this session')));
    releaseMock();
    write('Push the commit.\r');
    const visible = rows => rows.some(row => row.includes('Watcher · Git push evidence:'));
    await waitFor('background watcher note', visible);
    assert.equal(requests, 1);
    assert.equal(reviews, 1);
    write('/reload\r');
    await waitFor('watcher note after reload', rows => visible(rows) && rows.some(row => /Reloaded keybindings, extensions/.test(row)));
    assert.equal(requests, 1);
    assert.equal(reviews, 1);
    console.log('PASS: one review, one durable note, and no additional main-model request');
    if (parallelWatch) {
      write('Push the next commit.\r');
      await waitFor('two notes after the second review', rows => rows.filter(row => row.includes('Watcher · Git push evidence:')).length === 2);
      assert.equal(requests, 2);
      assert.equal(reviews, 2);
      const thread = reviewBodies[1].messages.filter(message => message.role === 'user' || message.role === 'assistant');
      assert.deepEqual(thread.map(message => message.role), ['user', 'assistant', 'user']);
      assert.match(JSON.stringify(thread[0].content), /I pushed the commit/);
      assert.match(JSON.stringify(thread[2].content), /I pushed the commit/);
      assert.doesNotMatch(JSON.stringify(thread), /Push the (?:next )?commit/);
      assert.ok(reviewBodies.every(body => !body.tools?.length));
      const storage = join(agentDir, 'turn-watcher-sessions');
      const files = (await readdir(storage, { recursive: true })).filter(path => path.endsWith('.jsonl'));
      assert.equal(files.length, 1, 'both reviews must use a single separate Pi transcript');
      const entries = (await readFile(join(storage, files[0]), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.equal(entries[0].type, 'session');
      assert.ok(entries[0].id);
      const messages = entries.filter(entry => entry.type === 'message').map(entry => entry.message).filter(message => message.role !== 'system');
      assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant']);
      assert.equal(JSON.parse(messages[1].content.find(item => item.type === 'text').text).kind, 'flag');
      console.log('PASS: a separate tool-free Pi transcript continues after reload');
    }
    write('/turn-watcher\r');
    await waitFor('watcher table with an active row', rows => rows.some(row => /Git push evidence\s+Active\s+.*local\/reviewer/.test(row)) && rows.some(row => row.includes('toggle for this session')));
    write('\r');
    await waitFor('watcher table with an inactive row', rows => rows.some(row => /Git push evidence\s+Inactive\s+.*local\/reviewer/.test(row)));
    const db = new DatabaseSync(join(agentDir, 'turn-watchers.sqlite'), { readOnly: true });
    const watchers = db.prepare('SELECT data FROM watchers').all();
    db.close();
    assert.equal(watchers.length, 1);
    const watcher = JSON.parse(watchers[0].data);
    assert.deepEqual(watcher.reviewer, { provider: 'local', model: 'reviewer' });
    assert.equal(watcher.mode, mode);
    assert.deepEqual(Object.values(watcher.sessions), [false]);
    console.log('PASS: /turn-watcher shows a table and toggles the selected row for this session only');
  } else {
  await start();
  write(prompt + '\r');
  await waitFor('working row includes the advancing turn timer', rows => rows.some(row => /\bWorking · Turn elapsed: 0:0[1-9]\s*$/.test(row)) && !rows.some(row => /^\s*Turn elapsed:/.test(row)));
  releaseMock();
  await waitFor('mock reply', rows => rows.some(row => row.includes('Mock response complete')) && requests === 1);
  await waitFor('final duration after the reply and above the editor', rows => {
    const reply = rows.findIndex(row => row.includes('Mock response complete'));
    const duration = rows.findIndex(row => /\bTurn duration: 0:0[1-9] · Tokens: 100 uncached in \/ 0 cached in \/ 4 out\b/.test(row));
    const editorBorder = rows.findIndex((row, index) => index > duration && /^─{10,}$/.test(row));
    return reply >= 0 && duration > reply && editorBorder > duration &&
      rows[reply].indexOf('Mock response complete') === rows[duration].indexOf('Turn duration:');
  });
  console.log('PASS: turn timer advances during work and appends the final duration after the reply');
  write('/settings\r');
  await waitFor('settings picker', rows => rows.some(row => /enter\/space to change/i.test(row)));
  write('\x1b');
  await waitFor('settings picker closed', rows => !rows.some(row => /enter\/space to change/i.test(row)));
  write('/snippet\r');
  await waitFor('snippet picker', rows => rows.some(row => row.includes('No saved snippets')));
  write('\x1b');
  await waitFor('snippet picker closed', rows => !rows.some(row => row.includes('No saved snippets')));
  await slashS();
  write('\x7f');
  await waitFor('one backspace leaves slash in the draft', () => editorLine().trim() === '/');
  write('\x7f');
  await waitFor('completion and draft cleared', rows => !rows.some(row => /Open settings menu/.test(row) || row.trim() === '/s'));
  write('\x1b[A');
  await waitFor('Up Arrow recalls the sentinel in the editor', () => editorLine().trim() === prompt);
  console.log('PASS: Up Arrow recalls the plain prompt, not /snippet');
  write('\x1b[B');
  await waitFor('Down Arrow restores the empty draft', () => editorLine().trim() === '');
  write('/reload\r');
  await waitFor('reload completion', rows => rows.some(row => /Reloaded keybindings, extensions/.test(row)));
  await waitFor('first duration still visible after reload', rows => rows.some(row => row.includes('Turn duration:')));
  write('second probe turn\r');
  await waitFor('both turn durations remain in chat', rows => requests === 2 && rows.filter(row => row.includes('Turn duration:')).length === 2);
  console.log('PASS: turn duration remains after reload and after a later turn');
  await slashS();
  console.log('PASS: ranking survives /reload');
  await stop();
  await start();
  await slashS();
  console.log('PASS: ranking survives process restart');
  }
} finally {
  releaseMock();
  try { await stop(); }
  finally { server.closeAllConnections(); server.close(); if (!proc) await rm(workspace, { force: true, recursive: true, maxRetries: 5 }); }
}
