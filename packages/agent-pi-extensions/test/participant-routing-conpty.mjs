// Windows: node test/participant-routing-conpty.mjs <Pi dist/cli.js> <node-pty and @xterm/headless directory> [--participants]
// --live <primary> <side> uses configured providers for a synthetic exchange.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [cli, deps] = process.argv.slice(2, 4).map(arg => resolve(arg));
const live = process.argv[4] === '--live';
const production = live || process.argv[4] === '--participants';
const [primary, side] = live ? process.argv.slice(5) : ['local/probe', 'local/first'];
assert.ok(primary && side);
const require = createRequire(join(deps, 'package.json'));
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');
const fixture = fileURLToPath(new URL(production ? '../extensions/participants.ts' : './fixtures/participant-routing.ts', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'pi-participant-routing-'));
const agent = join(root, 'agent');
const trace = join(root, 'inputs.jsonl');
const requests = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk.toString();
  const request = JSON.parse(body);
  requests.push(request);
  const { model } = request;
  const n = requests.filter(r => r.model === model).length;
  const direct = production && model === 'first' && !request.tools?.length;
  const content = direct ? 'private-answer-712' : model === 'probe' ? `Native response received ${n}` : `Side contribution ${n}`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const list = model === 'probe' && n === 5;
  const manage = production && model === 'probe' && n === 7;
  const participant = production && model === 'first' && !direct;
  const reading = participant && request.messages.at(-1).role !== 'tool' && request.tools.some(tool => tool.function.name === 'read');
  const call = reading ? { name: 'read', arguments: '{"path":"objective.md"}' } : participant ? { name: 'publish', arguments: JSON.stringify({ text: content }) } : manage ? { name: 'manage_participants', arguments: '{"command":"pause"}' } : { name: 'ls', arguments: '{"path":"samples"}' };
  const response = list || manage || participant ? { role: 'assistant', content: participant ? null : manage ? 'Pausing.' : 'Listing the sample.', tool_calls: [{ index: 0, id: `call${n}`, type: 'function', function: call }] } : { role: 'assistant', content };
  for (const [delta, finish_reason] of [[response, null], [{}, list || manage || participant ? 'tool_calls' : 'stop']]) {
    const data = { id: 'probe', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] };
    if (finish_reason) data.usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 40 } };
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});
const size = { cols: 130, rows: 40 };
const term = new Terminal({ ...size, allowProposedApi: true });
let proc, exited = false;
async function waitFor(label) {
  let screen;
  for (let i = 0; i < (live ? 1600 : 300) && !exited; i++) {
    const b = term.buffer.active;
    screen = Array.from({ length: size.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true)).join('\n');
    if (typeof label === 'function' ? label(screen) : screen.includes(label)) return screen;
    await sleep(50);
  }
  throw Error(`Missing ${label}; requests: ${requests.map(r => r.model)}\n${screen}`);
}
async function type(line, expected) {
  proc.write(line + '\r');
  return waitFor(expected);
}
async function native() {
  if (live) await type(`/participants connect ${side}`, 'Connect side participants to native Pi?');
  else {
    await type('/participants', 'Participants · 0/10 · Disconnected');
    proc.write('\t');
    await waitFor('A · Select provider');
    await type('', 'A · Select model (local)');
    await type('', 'Connect side participants to native Pi?');
  }
  await type('', 'Name for A (');
  await type('', live ? 'Connected to Main' : 'Participants · 1/10 · Connected');
  if (live) {
    const nickname = side.split(/[-/]/).at(-1);
    const prefix = `A (${side}): `;
    await type(`${nickname}, can you hear us?`, screen => screen.split('\n').some(line => {
      const text = line.trim();
      return text.startsWith(prefix) && !text.startsWith(prefix + 'allow') && text.length > prefix.length;
    }));
    await type('/participants status', 'last run: published');
    console.log('PASS: automatic reply to a direct question by name', primary, side);
    return;
  }
  proc.write('first');
  await waitFor('Filter: first');
  await type('', 'Future deliveries');
  await type('', 'Require approval');
  await type('', 'Future deliveries');
  proc.write('\x1b');
  await waitFor('Filter: first');
  proc.write('\x1b');
  await waitFor(screen => screen.includes('Publication A: allow') && !screen.includes('Filter: first'));
  const screen = await type('first-native-input', 'A (local/first): Side contribution 1');
  assert.doesNotMatch(screen, /Draft awaiting review/);
  assert.deepEqual(requests.map(r => r.model), ['probe', 'first']);
  assert.deepEqual(requests[1].tools.map(t => t.function.name), ['publish', 'silent']);
  const current = request => {
    const { content } = request.messages.at(-1);
    return JSON.parse(typeof content === 'string' ? content : content[0].text);
  };
  const input = i => current(requests[i]).messages;
  assert.deepEqual(input(1), [{ author: 'O', text: 'first-native-input' }, { author: 'P', text: 'Native response received 1' }]);
  await waitFor('Main + participants · Tokens: 120 uncached in / 80 cached in / 20 out');
  await type('/participants usage', 'local/first · Tokens: 60 uncached in / 40 cached in / 10 out');
  await type('/session', 'Cached: 80 (40.0%)');
  await type('/dm A', 'Private → A (local/first)');
  await type('private-question-712', 'private-answer-712');
  assert.equal(requests.length, 3);
  const dm = requests.pop();
  assert.equal(dm.model, 'first');
  assert.deepEqual(current(dm), { actor: 'A', question: 'private-question-712' });
  assert.doesNotMatch(JSON.stringify(dm.messages), /first-native-input/);
  proc.write('\x1b');
  await waitFor(screen => !screen.includes('private-answer-712'));
  await type('/dm A', 'Private → A (local/first)');
  await type('private-followup-712', 'private-answer-712');
  const followup = requests.pop();
  assert.equal(current(followup).question, 'private-followup-712');
  assert.match(JSON.stringify(followup.messages), /private-question-712/);
  assert.match(JSON.stringify(followup.messages), /private-answer-712/);
  assert.doesNotMatch(JSON.stringify(followup.messages), /first-native-input|Side contribution/);
  proc.write('\x1b');
  await waitFor(screen => !screen.includes('private-answer-712'));
  await type('/participants publication A deny', 'Publication A: deny');
  await type('second-native-input', 'Native response received 2');
  for (let i = 0; requests.length < 4 && i < 100; i++) await sleep(50);
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests[2].messages), /Side contribution 1/);
  assert.match(JSON.stringify(requests[3].messages), /first-native-input/);
  assert.equal(input(3).filter(m => m.author === 'A').length, 0);
  assert.doesNotMatch(JSON.stringify(input(3)), /first-native-input|Side contribution 1/);
  await sleep(300);
  const hasManagement = request => !!request.tools?.some(tool => tool.function.name === 'manage_participants');
  assert.equal(hasManagement(requests[0]), false);
  await type('/participants management on', 'Main model management: on');
  await type('/participants publication A allow', 'Publication A: allow');
  await type('/participants context A exclude P', 'excluded: P');
  await type('/participants delivery deny O A', 'Main delivery O -> A: deny');
  await type('third-native-input', 'Native response received 3');
  await sleep(350);
  assert.equal(requests.length, 5);
  assert.equal(hasManagement(requests[4]), true);
  await type('/participants management off', 'Main model management: off');
  await type('/participants delivery reset O A', 'Main delivery O -> A: reset');
  const allowed = await type('fourth-native-input', 'A (local/first): Side contribution 3');
  assert.doesNotMatch(allowed, /Side contribution 2/);
  assert.equal(requests.length, 7);
  assert.equal(hasManagement(requests[5]), false);
  assert.doesNotMatch(JSON.stringify(requests[6].messages), /first-native-input/);
  assert.ok(input(6).every(m => m.author !== 'P'));
  assert.doesNotMatch(JSON.stringify(input(6)), /third-native-input|Side contribution 2/);
  await type('/participants context A include P', 'excluded: none');
  const toolScreen = await type('list-samples', 'A (local/first): Side contribution 4');
  assert.match(toolScreen, /00-visible/);
  assert.doesNotMatch(toolScreen, /99-hidden/);
  assert.match(JSON.stringify(requests[8].messages), /99-hidden/);
  assert.doesNotMatch(JSON.stringify(requests[9].messages), /first-native-input/);
  assert.match(JSON.stringify(requests[9].messages), /fourth-native-input/);
  const rows = input(9);
  assert.deepEqual(rows.slice(-4).map(row => row.author), ['O', 'P', 'T', 'P']);
  assert.match(rows.at(-2).text, /ls .*samples/);
  assert.match(rows.at(-2).text, /00-visible/);
  assert.doesNotMatch(JSON.stringify(rows), /99-hidden|\\u001b/);
  await type('/participants management on', 'Main model management: on. A (local/first): allow');
  const managementScreen = await type('pause-participants', 'Native response received 8');
  assert.ok(managementScreen.includes(`Main model [P] (${primary}): manage_participants command="pause"`), managementScreen);
  assert.ok(managementScreen.includes('Side requests paused'));
  assert.match(requests[11].messages.at(-1).content, /Side requests paused/);
  await type('/participants name A Luna', 'Participant A: Luna');
  await type('/participants publication A deny', 'Publication Luna [A]: deny');
  await type('/reload', 'Reloaded keybindings');
  await type('/participants status', 'management: on. Paused. Luna [A] (local/first): deny');
  await type('/participants disconnect', 'Disconnect all participants?');
  await type('', 'Side participants disconnected');
  await type(`/participants connect ${side}`, 'Connect side participants to native Pi?');
  await type('', 'Enter or Esc to keep Luna');
  await type('Nova', 'Nova [A] (local/first): allow');
  await writeFile(join(root, 'objective.md'), 'sample-file-731');
  await type('/participants', 'Participants · 1/10 · Connected');
  await type('', '→ Publication: Automatic');
  proc.write('\x1b[B'.repeat(6));
  await waitFor('→ Context and caching');
  await type('', '→ Share tool results: Off');
  await type('', '→ Off');
  await waitFor('On demand');
  proc.write('\x1b');
  await waitFor('→ Share tool results: Off');
  proc.write('\x1b');
  await waitFor('Participant settings');
  proc.write('\x1b');
  await waitFor('→ Publication: Automatic');
  proc.write('\x1b[B\x1b[B');
  await waitFor('→ File access: Off');
  await type('', '→ Off');
  proc.write('\x1b[B');
  await waitFor('→ On');
  await type('', 'to read local text files?');
  await type('', 'File access: On');
  proc.write('\x1b');
  await waitFor('Participants · 1/10');
  proc.write('\x1b');
  await waitFor(screen => screen.includes('File access for Nova [A]: on') && !screen.includes('Participants · 1/10'));
  await type('/reload', 'Reloaded keybindings');
  await type('/participants status', 'Nova [A] (local/first): allow; File access: on');
  await type('Inspect objective.md', 'Nova [A] (local/first): Side contribution 6');
  await type('/participants', 'Participants · 1/10 · Connected');
  await type('', '→ Publication: Automatic');
  proc.write('\x1b[B'.repeat(7));
  await waitFor('→ Compaction');
  await type('', '→ Compact now');
  await type('', screen => screen.includes('No history was compacted') && screen.includes('Public: too short') &&
    screen.includes('Private: no history') && screen.includes('Wait for more messages') && screen.includes('→ Back'));
  await type('', '→ Compact now');
  for (const label of ['Participant settings', '→ Publication: Automatic', 'Participants · 1/10']) {
    proc.write('\x1b');
    await waitFor(label);
  }
  proc.write('\x1b');
  await waitFor(screen => !screen.includes('Participants · 1/10'));
  await waitFor('[A] local/first · Tokens: 120 uncached in / 80 cached in / 20 out');
  const usage = await type('/participants usage', '[A] local/first (previous) · Tokens: 240 uncached in / 160 cached in / 40 out');
  assert.match(usage, /Main \+ participants · Tokens: 900 uncached in \/ 600 cached in \/ 150 out/);
  assert.doesNotMatch(JSON.stringify(input(13)), /first-native-input|00-visible|Side contribution/);
  assert.deepEqual(requests[13].tools.map(t => t.function.name), ['publish', 'silent', 'read']);
  assert.equal(requests[14].messages.at(-1).role, 'tool');
  assert.match(JSON.stringify(requests[14].messages.at(-1)), /sample-file-731/);
  await type('Probe, stay silent. Nova, answer directly', 'Nova [A] (local/first): Side contribution 8');
  assert.deepEqual(requests.slice(15).map(r => r.model), ['first', 'first']);
  assert.match(JSON.stringify(requests[15].messages), /Nova, answer directly/);
  assert.match(JSON.stringify(requests[15].messages), /sample-file-731/);
  assert.deepEqual(requests[15].tools, requests[13].tools);
  await type('/participants settings A', 'Participant settings');
  await type('', 'Start Main after publication: Off [Inherited]');
  await type('', 'Inherit default');
  proc.write('\x1b[B');
  await waitFor('→ On');
  await type('', 'paid Main turn');
  await type('', 'Updated A settings.');
  await type('trigger-follow-up', 'Native response received 11');
  await sleep(350);
  assert.deepEqual(requests.slice(17).map(r => r.model), ['probe', 'first', 'first', 'probe']);
  assert.match(JSON.stringify(requests[20].messages), /Side contribution 10/);
  await type('/participants disconnect', 'Disconnect all participants?');
  await type('', 'Side participants disconnected');
  await type('/participants management on', 'management: on. Disconnected');
  await type('control-input', 'Native response received 12');
  await sleep(250);
  assert.equal(requests.length, 22);
  assert.equal(hasManagement(requests[21]), true);
  assert.doesNotMatch(JSON.stringify(requests[21]), /sample-file-731/);
  assert.match(JSON.stringify(requests[7].messages), /Side contribution 3/);
  assert.doesNotMatch(JSON.stringify(requests[7].messages), /Side contribution 2|\/participants publication/);
  assert.doesNotMatch(JSON.stringify(requests), /private-(question|answer|followup)-712/);
  const files = await readdir(agent, { recursive: true, withFileTypes: true });
  assert.ok(files.some(f => f.name.endsWith('.jsonl')));
  for (const file of files.filter(f => f.isFile())) {
    const data = await readFile(join(file.parentPath, file.name));
    assert.doesNotMatch(data.toString(), /private-(question|answer|followup)-712/, file.name);
  }
  console.log('PASS: private editor and reply isolated from Main and public participant requests; publication, context, delivery, rendered ls preview, menu-enabled file read, disconnect');
}
async function routingProbe() {
  await type('/participants', 'Participant destinations');
  async function send(index, room, text, expected) {
    await type('\x1b[B'.repeat(index), `Participant destination: ${room}`);
    await type(text, `${room}: ${expected}`);
    assert.equal(requests.length, 0);
  }
  await send(0, 'Main', 'shared-first', 'A received 1, B received 1');
  await send(1, 'With B', '/reload private-second', 'B received 1');
  await send(2, 'Notes', '!echo solo-third', 'saved locally');
  await send(0, 'Main', 'shared-last', 'A received 2, B received 2');
  proc.write('\x1b');
  await waitFor('Participant probe closed');
  const first = { room: 'Main', text: 'shared-first' };
  const last = { room: 'Main', text: 'shared-last' };
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls, [
    { id: 'A', input: [first] }, { id: 'B', input: [first] },
    { id: 'B', input: [{ room: 'With B', text: '/reload private-second' }] },
    { id: 'A', input: [first, last] }, { id: 'B', input: [first, last] },
  ]);
  await type('native-control', 'Native response received');
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests[0]), /shared-first|private-second|solo-third|shared-last/);
  console.log('PASS: isolated routing fixture');
}
try {
  await mkdir(agent);
  if (production && !live) {
    await mkdir(join(root, 'samples'));
    for (let i = 0; i < 20; i++) await writeFile(join(root, 'samples', `${String(i).padStart(2, '0')}-visible`), '');
    await writeFile(join(root, 'samples', '99-hidden'), '');
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const local = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local', models: [{ id: 'probe' }, { id: 'first' }] };
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { local } }));
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ radiusIntroShown: true, quietStartup: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(systemroot|windir|comspec|path|pathext|temp|tmp|userprofile|appdata|localappdata)$/i.test(k)));
  proc = pty.spawn(process.execPath, [cli, ...(production && !live ? ['--session-dir', join(agent, 'sessions'), '--tools', 'ls,read,manage_participants'] : ['--no-session', '--no-tools']), '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--model', primary, '-e', fixture], {
    ...size, cwd: root, env: { ...env, ...(live ? {} : { PI_CODING_AGENT_DIR: agent }), PARTICIPANT_PROBE_TRACE: trace, CI: '1', TERM: 'xterm-256color' },
  });
  proc.onExit(() => { exited = true; });
  proc.onData(data => term.write(data));
  term.onData(data => { if (!exited) proc.write(data); });
  await waitFor(primary.split('/').at(-1));
  if (production) await native(); else await routingProbe();
} finally {
  if (proc && !exited) {
    proc.kill();
    for (let i = 0; i < 100 && !exited; i++) await sleep(50);
  }
  term.dispose(); server.closeAllConnections(); server.close();
  if (!proc || exited) await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
