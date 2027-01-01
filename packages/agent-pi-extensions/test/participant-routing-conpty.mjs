// Windows: node test/participant-routing-conpty.mjs <Pi dist/cli.js> <node-pty and @xterm/headless directory> [--participants]
// --live <primary> <side> uses configured providers for a synthetic exchange.
// --compaction-drain tests /compact with a local provider and a held participant reply.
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
const idleOnly = process.argv[4] === '--idle-only';
const idle = fileURLToPath(new URL('../extensions/idle-compaction.ts', import.meta.url));
const paired = process.argv[4] === '--equivalence';
const stockDisplay = process.argv[4] === '--stock-display';
const drainProbe = process.argv[4] === '--compaction-drain';
const production = live || paired || stockDisplay || drainProbe || process.argv[4] === '--participants';
const pair = paired ? (await import('./participant-equivalence.mjs')).comparison() : undefined;
const clock = fileURLToPath(new URL('./fixtures/participant-clock.cjs', import.meta.url));
const [primary, side] = live ? process.argv.slice(5) : ['local/probe', 'local/first'];
assert.ok(primary && side);
const require = createRequire(join(deps, 'package.json'));
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');
const fixture = fileURLToPath(new URL(paired ? './fixtures/participant-pair.ts' : production ? '../extensions/participants.ts' : './fixtures/participant-routing.ts', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'pi-participant-routing-'));
const agent = join(root, 'agent');
const trace = join(root, 'inputs.jsonl');
const traceInput = process.argv[4] === '--participants';
const inputProbe = fileURLToPath(new URL('./fixtures/participant-input-trace.ts', import.meta.url));
const requests = [];
const replyGate = Promise.withResolvers(), summaryGate = Promise.withResolvers();
const isSummary = r => r.model === 'probe' && JSON.stringify(r.messages).includes('structured context checkpoint summary');
let holdReview = false, holdParticipants = false, sendHidden = false;
const hiddenText = 'peer-only-marker-918';
const reviewRequest = r => r.model === 'probe' && JSON.stringify(r.messages.at(-1).content).includes('Review this');
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk.toString();
  const request = JSON.parse(body);
  requests.push(request);
  if (drainProbe && request.model === 'first') await replyGate.promise;
  if (drainProbe && isSummary(request)) await summaryGate.promise;
  // Keep the selected provider call open until the test process exits.
  if ((holdReview && reviewRequest(request)) || (holdParticipants && request.model !== 'probe')) return;
  if (traceInput && request.model === 'probe' && JSON.stringify(request.messages.at(-1)).includes('fourth-native-input')) {
    console.log(`TRACE provider ${Date.now()} port=${server.address().port}`);
  }
  if (pair) return pair.serve(request, res);
  const { model } = request;
  const n = requests.filter(r => r.model === model).length;
  const direct = production && model === 'first' && !request.tools?.length;
  const content = stockDisplay && model !== 'probe' ? `Reply from ${model}` : direct ? 'private-answer-712' : model === 'probe' ? `Native response received ${n}` : `Side contribution ${n}`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const midTurn = production && model === 'probe' && request.messages.at(-1).role === 'user' && JSON.stringify(request.messages.at(-1).content).includes('mid-turn-test') && request.tools?.length > 0;
  const list = model === 'probe' && (n === 7 || midTurn);
  const manage = production && model === 'probe' && n === 10;
  const participant = stockDisplay ? model !== 'probe' : production && model === 'first' && !direct;
  const reading = participant && request.messages.at(-1).role !== 'tool' && request.tools.some(tool => tool.function.name === 'read');
  const hidden = sendHidden && model === 'first' && !reading;
  if (hidden) sendHidden = false;
  const call = hidden ? { name: 'publish', arguments: JSON.stringify({ recipient: 'B', text: hiddenText }) } : reading ? { name: 'read', arguments: '{"path":"objective.md"}' } : participant ? { name: 'publish', arguments: JSON.stringify({ text: content }) } : manage ? { name: 'manage_participants', arguments: '{"command":"status"}' } : { name: 'ls', arguments: '{"path":"samples"}' };
  const response = list || manage || participant ? { role: 'assistant', content: participant ? null : manage ? 'Pausing.' : 'Listing the sample.', tool_calls: [{ index: 0, id: `call${n}`, type: 'function', function: call }] } : { role: 'assistant', content };
  for (const [delta, finish_reason] of [[response, null], [{}, list || manage || participant ? 'tool_calls' : 'stop']]) {
    const data = { id: 'probe', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] };
    if (finish_reason) data.usage = { prompt_tokens: midTurn ? 65000 : 100, completion_tokens: 10, total_tokens: midTurn ? 65010 : 110, prompt_tokens_details: { cached_tokens: 40 } };
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});
const size = { cols: 130, rows: 48 };
const term = new Terminal({ ...size, allowProposedApi: true });
let proc, exited = false;
async function waitFor(label, attempts = live ? 1600 : 300) {
  let screen;
  for (let i = 0; i < attempts && !exited; i++) {
    pair?.check();
    const b = term.buffer.active;
    screen = Array.from({ length: size.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true)).join('\n');
    if (typeof label === 'function' ? label(screen) : screen.includes(label)) return screen;
    await sleep(50);
  }
  throw Error(`Missing ${label}; requests: ${requests.map(r => r.model)}\n${screen}`);
}
async function type(line, expected) {
  if (line.startsWith('/participants') || (traceInput && line.endsWith('-native-input'))) {
    // Do not send a carriage return in the same write as editor text.
    proc.write(line);
    await waitFor(screen => screen.split('\n').some(row => row.trim() === line));
    if (line === 'fourth-native-input') console.log(`TRACE editor ready; submit ${Date.now()} pid=${proc.pid} session=${agent}`);
    proc.write('\x1b[13u');
  } else proc.write(line + (paired ? '\x1b[13u' : '\r'));
  return waitFor(expected);
}
async function compactionDrain() {
  const { DatabaseSync } = await import('node:sqlite');
  // Give /compact a complete turn to summarize before connecting A.
  await type('seed history for this terminal test', 'Native response received 1');
  await type('retain this recent turn', 'Native response received 2');
  await type(`/participants connect ${side}`, 'Connect side participants to native Pi?');
  await type('', 'Name for A (');
  await type('', 'Connected to Main');
  await type('@A Publish the test marker', () => requests.some(r => r.model === 'first'));
  await type('/compact', () => requests.some(isSummary));
  // No more terminal input. Hold the summary until A's publication is queued.
  console.log('Summary requested; releasing A');
  replyGate.resolve();
  const folder = join(agent, 'sessions');
  const sessions = (await readdir(folder)).filter(name => name.endsWith('.jsonl'));
  assert.equal(sessions.length, 1);
  const entries = async () => (await readFile(join(folder, sessions[0]), 'utf8')).trim().split('\n').map(JSON.parse);
  const files = (await readdir(agent, { recursive: true })).filter(name => name.endsWith('.diagnostics.sqlite'));
  assert.equal(files.length, 1);
  const db = new DatabaseSync(join(agent, files[0]), { readOnly: true });
  try {
    const queued = db.prepare("SELECT count(*) AS n FROM history WHERE actor='A' AND operation='publication' AND event='local-queue'");
    await waitFor(() => queued.get().n === 1);
  } finally { db.close(); }
  const posts = rows => rows.filter(e => e.customType === 'narada:participant-post-v2');
  assert.equal(posts(await entries()).length, 0);
  const main = () => requests.filter(r => r.model === 'probe' && !isSummary(r));
  assert.equal(main().length, 2);
  console.log('A in local-queue; releasing summary');
  summaryGate.resolve();
  await waitFor(() => main().length > 2);
  await waitFor(`Native response received ${requests.filter(r => r.model === 'probe').length}`);
  await sleep(500);
  const rows = await entries();
  assert.equal(rows.filter(e => e.type === 'compaction').length, 1);
  assert.deepEqual(posts(rows).map(e => [e.details.actor, e.content]), [['A', 'Side contribution 1']]);
  assert.ok(rows.indexOf(posts(rows)[0]) > rows.findIndex(e => e.type === 'compaction'));
  assert.equal(main().length, 3);
  assert.match(JSON.stringify(main().at(-1).messages.at(-1)), /Side contribution 1/);
  console.log('PASS: /compact saved one queued A post and triggered one Main request without further input');
}
async function idleMenu() {
  await type('/idle-compaction', '→ Compact after inactivity: Off');
  await waitFor('Minimum context use: 20%');
  await waitFor('Inactivity (minutes): 30');
  await type('', '→ Off · Current');
  proc.write('\x1b[B');
  await waitFor('→ On');
  await type('', 'Enable idle compaction for this session?');
  await type('', '→ Compact after inactivity: On');
  await type('', '→ On · Current');
  proc.write('\x1b[B');
  await waitFor('→ Off');
  await type('', '→ Compact after inactivity: Off');
  proc.write('\x1b');
  await waitFor(screen => !screen.includes('Compact after inactivity: Off'));
  console.log(`PASS: idle compaction menu ${idleOnly ? 'without' : 'with'} participants`);
}
async function native() {
  if (stockDisplay) await type('/participants connect local/first local/second local/third', 'Connect side participants to native Pi?');
  else if (live) await type(`/participants connect ${side}`, 'Connect side participants to native Pi?');
  else {
    await type('/participants', 'Participants · 0/10 · Disconnected');
    proc.write('\t');
    await waitFor('A · Select provider');
    await type('', 'A · Select model (local)');
    await type('', 'Connect side participants to native Pi?');
  }
  await type('', 'Name for A (');
  if (stockDisplay) {
    await type('', 'Name for B (');
    await type('', 'Name for C (');
    await type('', 'Connected to Main');
    await type('/participants name A Luna', 'Participant A: Luna');
    const screen = await type('Review this', s => ['first', 'second', 'third'].every(m => s.includes(`Reply from ${m}`)));
    function checkPairs(view) {
      assert.match(view, /━━ Published by \[A\] Luna ━+\s+Reply from first/);
      assert.match(view, /━━ Published by \[B\] ━+\s+Reply from second/);
      assert.match(view, /━━ Published by \[C\] ━+\s+Reply from third/);
      assert.equal(view.match(/Reply from /g)?.length, 3);
    }
    checkPairs(screen);
    await waitFor('Native response received 2');
    const latestMain = () => requests.filter(r => r.model === 'probe').at(-1);
    const userText = () => JSON.stringify(latestMain().messages.filter(m => m.role === 'user'));
    await waitFor(() => ['first', 'second', 'third'].every(name => userText().includes(`Reply from ${name}`)));
    const main = latestMain();
    for (const name of ['first', 'second', 'third']) assert.equal(userText().split(`Reply from ${name}`).length, 2);
    assert.doesNotMatch(JSON.stringify(main.messages), /Published by|narada:participant-post/);
    assert.ok(main.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('Reply from')));
    console.log('PASS: standard Pi displays three adjacent author/reply pairs and submits only reply text');
    return checkPairs;
  }
  await type('', live ? 'Connected to Main' : 'Participants · 1/10 · Connected');
  if (live) {
    const nickname = side.split(/[-/]/).at(-1);
    await type(`${nickname}, can you hear us?`, 'Published by [A]');
    await type('/participants status', 'last run: published');
    console.log('PASS: automatic reply to a direct question by name', primary, side);
    return;
  }
  proc.write('first');
  await waitFor('Search: first');
  await type('', 'Message sharing');
  await type('', 'Require approval');
  await type('', 'Message sharing');
  proc.write('\x1b[B'.repeat(5));
  await waitFor('→ Message sharing');
  await type('', '→ Operator: Included in requests');
  await type('', '→ Delivery: Allowed by default');
  await type('', '→ Allowed by default · Current');
  proc.write('\x1b[B'.repeat(2));
  await waitFor('→ Blocked');
  await type('', 'clears public and private session memory');
  proc.write('\x1b');
  await waitFor('→ Message sharing');
  proc.write('\x1b');
  await waitFor('Search: first');
  proc.write('\x1b');
  await waitFor(screen => screen.includes('Publication A: allow') && !screen.includes('Search: first'));
  const screen = await type('first-native-input', 'Side contribution 1');
  // Usage entries can appear before Pi consumes the queued user text.
  assert.match(screen, /Published by \[A\][\s\S]*Side contribution 1/);
  assert.doesNotMatch(screen, /Draft awaiting review/);
  await waitFor('Native response received 2');
  assert.deepEqual(requests.map(r => r.model), ['probe', 'first', 'probe']);
  assert.deepEqual(requests[1].tools.map(t => t.function.name), ['publish', 'silent']);
  const current = request => {
    const { content } = request.messages.at(-1);
    return JSON.parse(typeof content === 'string' ? content : content[0].text);
  };
  const input = i => current(requests[i]).messages;
  assert.deepEqual(input(1), [{ author: 'O', text: 'first-native-input' }, { author: 'P', text: 'Native response received 1' }]);
  await waitFor('Main + participants · Tokens: 120 uncached in / 80 cached in / 20 out');
  await type('/participants usage', 'local/first · Tokens: 60 uncached in / 40 cached in / 10 out');
  await type('/session', 'Cached: 120 (40.0%)');
  await type('/dm A', 'Private → A (local/first)');
  await type('private-question-712', 'private-answer-712');
  assert.equal(requests.length, 4);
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
  await type('second-native-input', 'Native response received 3');
  for (let i = 0; requests.length < 5 && i < 100; i++) await sleep(50);
  assert.equal(requests.length, 5);
  // The terminal showed a byline. The provider must see the same message
  // structure as the adjacent typed input, with only the submitted text changed.
  const post = requests[2].messages.at(-1), typed = requests[3].messages.at(-1);
  assert.equal(typed.role, 'user');
  assert.match(JSON.stringify(typed), /second-native-input/);
  assert.deepEqual(post, JSON.parse(JSON.stringify(typed).replace('second-native-input', 'Side contribution 1')));
  assert.match(JSON.stringify(requests[4].messages), /first-native-input/);
  assert.equal(input(4).filter(m => m.author === 'A').length, 0);
  assert.doesNotMatch(JSON.stringify(input(4)), /first-native-input|Side contribution 1/);
  await sleep(300);
  const hasManagement = request => !!request.tools?.some(tool => tool.function.name === 'manage_participants');
  assert.equal(hasManagement(requests[0]), false);
  await type('/participants management on', 'Main model management: on');
  await type('/participants publication A allow', 'Publication A: allow');
  await type('/participants context A exclude P', 'excluded: P');
  await type('/participants delivery deny O A', 'Main delivery O -> A: deny');
  await type('third-native-input', 'Native response received 4');
  await sleep(350);
  assert.equal(requests.length, 6);
  assert.equal(hasManagement(requests[5]), true);
  await type('/participants management off', 'Main model management: off');
  await type('/participants delivery reset O A', 'Main delivery O -> A: reset');
  const allowed = await type('fourth-native-input', 'Side contribution 3')
    .finally(async () => console.log('TRACE hooks', (await readFile(trace, 'utf8').catch(() => 'none')).trim()));
  const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => e.event), ['editor:CSI-Enter', 'input', 'before_agent_start']);
  assert.ok(events.every(e => e.pid === proc.pid));
  assert.doesNotMatch(allowed, /Side contribution 2/);
  await waitFor('Native response received 6');
  assert.equal(requests.length, 9);
  assert.equal(hasManagement(requests[6]), false);
  assert.doesNotMatch(JSON.stringify(requests[7].messages), /first-native-input/);
  assert.ok(input(7).every(m => m.author !== 'P'));
  assert.doesNotMatch(JSON.stringify(input(7)), /third-native-input|Side contribution 2/);
  await type('/participants context A include P', 'excluded: none');
  const toolScreen = await type('list-samples', 'Side contribution 4');
  assert.match(toolScreen, /00-visible/);
  assert.doesNotMatch(toolScreen, /99-hidden/);
  await waitFor('Native response received 9');
  assert.match(JSON.stringify(requests[10].messages), /99-hidden/);
  assert.doesNotMatch(JSON.stringify(requests[11].messages), /first-native-input/);
  assert.match(JSON.stringify(requests[11].messages), /fourth-native-input/);
  const rows = input(11);
  assert.deepEqual(rows.slice(-4).map(row => row.author), ['O', 'P', 'T', 'P']);
  assert.match(rows.at(-2).text, /ls .*samples/);
  assert.match(rows.at(-2).text, /00-visible/);
  assert.doesNotMatch(JSON.stringify(rows), /99-hidden|\\u001b/);
  await type('/participants management on', 'Main model management: on. A (local/first): allow');
  await type('/participants pause A', 'Paused. Recording continues.');
  const managementScreen = await type('participant-status', 'Native response received 11');
  assert.ok(managementScreen.includes(`Main model [P] (${primary}): manage_participants command="status"`), managementScreen);
  assert.match(requests[14].messages.at(-1).content, /Paused · A/);
  await type('/participants name A Luna', 'Participant A: Luna');
  await type('/participants publication A deny', 'Publication Luna [A]: deny');
  await type('/reload', 'Reloaded keybindings');
  await type('/participants status', 'management: on. Paused · Luna [A] (local/first): deny');
  await type('/participants disconnect', 'Disconnect all participants?');
  await type('', 'Side participants disconnected');
  await type(`/participants connect ${side}`, 'Connect side participants to native Pi?');
  await type('', 'Enter or Esc to keep Luna');
  await type('Nova', 'Nova [A]: Public instructions');
  proc.write('\x1b');
  await waitFor('Nova [A] (local/first): allow');
  await writeFile(join(root, 'objective.md'), 'sample-file-731');
  await type('/participants', 'Participants · 1/10 · Connected');
  await type('', '→ Publication: Automatic');
  proc.write('\x1b[B');
  await waitFor('→ Instructions: Inherited');
  // The earlier management result also contains the inheritance label.
  const inherited = 'Nova [A]: Public instructions (Inherited)';
  await type('', inherited);
  await type('', '4,000 characters maximum');
  const role = 'Check the scope.\r\nFlag errors.';
  proc.write(`\x1b[200~${role}\x1b[201~`);
  await waitFor('Flag errors.');
  await type('', 'Public instructions (Custom)');
  await type('', '4,000 characters maximum');
  await waitFor(screen => screen.includes('Check the scope.') && screen.includes('Flag errors.'));
  proc.write('\x1b');
  await waitFor('→ Edit');
  proc.write('\x1b[B'.repeat(2));
  await waitFor('→ Clear');
  await type('', 'Public instructions (None)');
  proc.write('\x1b[B');
  await waitFor('→ Use session default');
  await type('', inherited);
  await type('', '4,000 characters maximum');
  const longRole = Array.from({ length: 21 }, (_, i) => `Check item ${i + 1}.`).join('\n');
  proc.write(`\x1b[200~${longRole}\x1b[201~`);
  await waitFor(screen => screen.includes('+21 lines]') || screen.includes('Check item 21.'));
  await type('', 'View full instructions');
  proc.write('\x1b[B');
  await waitFor('→ View full instructions');
  await type('', '↑ ↓ Scroll');
  proc.write('\x1b[B');
  await waitFor('Check item 21.');
  proc.write('\x1b');
  await waitFor('→ View full instructions');
  proc.write('\x1b[B');
  await waitFor('→ Use session default');
  await type('', inherited);
  proc.write('\x1b');
  await waitFor('→ Instructions: Inherited');
  proc.write('\x1b[B'.repeat(5));
  await waitFor('→ Settings');
  await type('', '→ Conversation');
  proc.write('\x1b[B');
  await waitFor('→ Context and caching');
  await type('', '→ Share tool results: Off');
  await type('', '→ Inherit default · Current');
  await waitFor('On demand');
  proc.write('\x1b');
  await waitFor('→ Share tool results: Off');
  proc.write('\x1b');
  await waitFor('→ Context and caching');
  proc.write('\x1b');
  await waitFor('→ Settings');
  proc.write('\x1b[A'.repeat(2));
  await waitFor('→ File access: Off');
  await type('', '→ Off');
  proc.write('\x1b[B');
  await waitFor('→ On');
  await type('', 'to read local text files?');
  await type('', '→ File access: On');
  await type('', '→ On · Current');
  proc.write('\x1b[B');
  await waitFor('→ Off');
  await type('', 'Revoke file access for Nova [A]?');
  await waitFor('clears public and private session memory');
  proc.write('\x1b');
  await waitFor('→ File access: On');
  proc.write('\x1b');
  await waitFor('Participants · 1/10');
  proc.write('\x1b');
  await waitFor(screen => screen.includes('File access for Nova [A]: on') && !screen.includes('Participants · 1/10'));
  await type('/reload', 'Reloaded keybindings');
  await type('/participants status', 'Nova [A] (local/first): allow; File access: on');
  await type('Inspect objective.md', 'Side contribution 6');
  await waitFor('Native response received 13');
  await type('/participants', 'Participants · 1/10 · Connected');
  await type('', '→ Publication: Automatic');
  proc.write('\x1b[B'.repeat(7));
  await waitFor('→ Compaction');
  await type('', '→ Compact now');
  await type('', screen => screen.includes('No history was compacted') && screen.includes('Public: too short') &&
    screen.includes('Private: no history') && screen.includes('Wait for more messages') && screen.includes('→ Back'));
  await type('', '→ Compact now');
  for (const label of ['→ Compaction', 'Participants · 1/10']) {
    proc.write('\x1b');
    await waitFor(label);
  }
  proc.write('\x1b');
  await waitFor(screen => !screen.includes('Participants · 1/10'));
  await waitFor('[A] local/first · Tokens: 120 uncached in / 80 cached in / 20 out');
  const usage = await type('/participants usage', '[A] local/first (previous) · Tokens: 240 uncached in / 160 cached in / 40 out');
  assert.match(usage, /Main \+ participants · Tokens: 1,140 uncached in \/ 760 cached in \/ 190 out/);
  assert.doesNotMatch(JSON.stringify(input(16)), /first-native-input|00-visible|Side contribution/);
  assert.deepEqual(requests[16].tools.map(t => t.function.name), ['publish', 'silent', 'read']);
  assert.equal(requests[17].messages.at(-1).role, 'tool');
  assert.match(JSON.stringify(requests[17].messages.at(-1)), /sample-file-731/);
  await type('Probe, stay silent. Nova, answer directly', 'Side contribution 8');
  await waitFor('Native response received 14');
  assert.deepEqual(requests.slice(19).map(r => r.model), ['first', 'first', 'probe']);
  assert.match(JSON.stringify(requests[19].messages), /Nova, answer directly/);
  assert.match(JSON.stringify(requests[19].messages), /sample-file-731/);
  assert.deepEqual(requests[19].tools, requests[16].tools);
  await type('/participants auto-reply A on', 'paid Main turn');
  await type('', 'Main auto-reply to Nova [A]');
  await type('trigger-follow-up', 'Native response received 16');
  await sleep(350);
  assert.deepEqual(requests.slice(22).map(r => r.model), ['probe', 'first', 'first', 'probe']);
  assert.match(JSON.stringify(requests[25].messages), /Side contribution 10/);
  // Published posts must not consume or replace a repeat iteration.
  await type('/repeat 2 repeat-probe-712', 'Repeat stopped: completed');
  const repeated = await waitFor('Native response received 20');
  assert.match(repeated, /╭─ Published by \[A\] Nova[^\n]*\n(?:│[^\n]*\n)*│ Side contribution 12[\s\S]*╰─[\s\S]*╭─ Published by \[A\] Nova[^\n]*\n(?:│[^\n]*\n)*│ Side contribution 14/);
  assert.doesNotMatch(JSON.stringify(requests.slice(26)), /Published by \[A\]/);
  assert.deepEqual(requests.slice(26).map(r => r.model), ['probe', 'first', 'first', 'probe', 'probe', 'first', 'first', 'probe']);
  assert.match(JSON.stringify(requests[30].messages), /Side contribution 12/);
  for (const i of [27, 31]) {
    const input = JSON.stringify(requests[i].messages.at(-1));
    assert.match(input, /repeat-probe-712/);
    assert.doesNotMatch(input, /Iteration [12] of 2|Complete one substantive agent turn/);
  }
  console.log('PASS: native submissions and repeat iterations are separate');
  await type('/participants session-settings', '→ Conversation');
  await type('', '→ Auto-reply limit per exchange: 1');
  await type('', 'Current: 1');
  proc.write('\x1b[B');
  await waitFor('→ Edit');
  await type('', 'Auto-reply limit per exchange (1–99)');
  await type('3', 'Updated session settings.');
  await type('three-rounds', 'Native response received 24');
  await waitFor('Round 3 complete · Exchange complete · Auto-reply limit reached');
  await sleep(400);
  // Each native message has the same role and the same granted file tools.
  assert.deepEqual(requests.slice(34).map(r => r.model), ['probe', 'first', 'first', 'probe', 'first', 'first', 'probe', 'first', 'first', 'probe']);
  for (const [index, n, post] of [[38, 22, 16], [41, 23, 18]]) {
    assert.deepEqual(input(index), [{ author: 'A', text: `Side contribution ${post}` }, { author: 'P', text: `Native response received ${n}` }]);
    assert.deepEqual(current(requests[index]).newOperatorIndexes, []);
    assert.deepEqual(requests[index].tools, requests[35].tools);
  }
  assert.match(JSON.stringify(requests[34].messages), /Side contribution 14/);
  assert.match(JSON.stringify(requests[34].messages.at(-1)), /three-rounds/);
  console.log('PASS: one operator prompt starts three automatic replies, then stops');
  await type('/participants disconnect', 'Disconnect all participants?');
  await type('', 'Side participants disconnected');
  await type('/participants management on', 'management: on. Disconnected');
  await type('control-input', 'Native response received 25');
  await sleep(250);
  assert.equal(requests.length, 45);
  assert.equal(hasManagement(requests[44]), true);
  assert.match(JSON.stringify(requests[44].messages), /Side contribution 20/);
  assert.match(JSON.stringify(requests[44].messages.at(-1)), /control-input/);
  assert.doesNotMatch(JSON.stringify(requests[44]), /sample-file-731/);
  assert.match(JSON.stringify(requests[9].messages), /Side contribution 3/);
  assert.doesNotMatch(JSON.stringify(requests[9].messages), /Side contribution 2|\/participants publication/);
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
probe: try {
  await mkdir(agent);
  if (production && !live) {
    await mkdir(join(root, 'samples'));
    for (let i = 0; i < 20; i++) await writeFile(join(root, 'samples', `${String(i).padStart(2, '0')}-visible`), '');
    await writeFile(join(root, 'samples', '99-hidden'), '');
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const local = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local', models: [{ id: 'probe', contextWindow: 128000 }, { id: 'first' }, ...(stockDisplay ? [{ id: 'second' }, { id: 'third' }] : paired ? [{ id: 'second' }] : [])] };
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { local } }));
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ radiusIntroShown: true, quietStartup: true, ...((paired || drainProbe) && { compaction: { keepRecentTokens: 1 } }) }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(systemroot|windir|comspec|path|pathext|temp|tmp|userprofile|appdata|localappdata)$/i.test(k)));
  const extensions = [idleOnly ? idle : fixture, ...(traceInput ? [inputProbe] : [])];
  if (production && !live) {
    extensions.push(idle, ...['readiness', 'scheduler', 'auto-compact', 'repeat-turns'].map(name =>
      fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url))));
    if (stockDisplay && process.argv.includes('--repeat-first')) {
      extensions.unshift(extensions.pop());
      console.log('Load repeat before participants');
    }
  }
  const launch = (crashProbe, ...extra) => pty.spawn(process.execPath, [...(paired ? ['--require', clock] : []), cli, ...extra, ...(production && !live ? ['--session-dir', join(agent, 'sessions'), '--tools', 'ls,read,manage_participants'] : ['--no-session', '--no-tools']), '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--model', primary, ...extensions.flatMap(path => ['-e', path])], {
    // WinPTY does not attach a console-list helper to an already terminated child.
    ...size, ...(crashProbe ? { useConpty: false } : {}), cwd: root, env: { ...env, ...(live ? {} : { PI_CODING_AGENT_DIR: agent }), PARTICIPANT_PROBE_TRACE: trace, CI: '1', TERM: 'xterm-256color' },
  });
  function start(...extra) {
    exited = false;
    const crashProbe = extra[0] === '--crash-probe';
    proc = launch(crashProbe, ...(crashProbe ? extra.slice(1) : extra));
    proc.onExit(() => { exited = true; });
    proc.onData(data => term.write(data));
  }
  start();
  term.onData(data => { if (!exited) proc.write(data); });
  await waitFor(primary.split('/').at(-1));
  if (drainProbe) {
    await compactionDrain();
    break probe;
  }
  if (paired) {
    await pair.run({ agent, root, type, waitFor, requests, send: s => proc.write(s.replace(/\r$/, '\x1b[13u')),
      start,
      async stop() {
        proc.kill();
        for (let i = 0; i < 100 && !exited; i++) await sleep(50);
        assert.ok(exited);
        term.reset();
      },
    });
  } else if (production && !live && !stockDisplay) {
    await type('/scheduler', '→ Add scheduled prompt');
    await type('', 'Schedule name');
    await type('Daily check', 'Prompt for Main');
    await type('Check the files', '→ Once');
    proc.write('\x1b[B');
    await type('', 'Minutes (1–525600)');
    await type('60', '→ Set number of runs');
    await type('', 'Number of runs (1–10000)');
    await type('2', 'Enable this schedule?');
    await type('', '● 1. Daily check');
    proc.write('\x1b[B');
    await type('', '→ View prompt');
    proc.write('\x1b[B');
    await type('', '○ 1. Daily check');
    proc.write('\x1b');
    await waitFor(screen => !screen.includes('→ Add scheduled prompt'));
    await type('/auto-compact', '→ This session: Inherit (35%)');
    await waitFor('Effective threshold: 35% (Built-in)');
    await type('', '→ Set percentage');
    await type('', 'Enter an integer from 1 to 100');
    await type('45', '→ This session: 45%');
    await waitFor('Effective threshold: 45% (This session)');
    proc.write('\x1b');
    await waitFor(screen => !screen.includes('→ This session: 45%'));
    console.log('PASS: automatic compaction menu');
  }
  if (!paired && !stockDisplay && (idleOnly || (production && !live))) await idleMenu();
  if (stockDisplay) {
    const checkPairs = await native();
    const folder = join(agent, 'sessions');
    const sessions = (await readdir(folder)).filter(name => name.endsWith('.jsonl'));
    assert.equal(sessions.length, 1);
    proc.kill();
    for (let i = 0; i < 100 && !exited; i++) await sleep(50);
    assert.ok(exited);
    term.reset();
    start('--session', join(folder, sessions[0]));
    checkPairs(await waitFor(s => (s.match(/Reply from /g) ?? []).length === 3));
    console.log('PASS: three author/reply pairs after restart');
    await type('/diagnostics actor=A operation=response', 'A response #1 replied Blocking');
    console.log('PASS: participant diagnostics available after restart');
    const before = requests.length;
    sendHidden = true;
    await type('/repeat-cycle 1 3 --yes', 'Repeat stopped: completed');
    assert.equal(sendHidden, false);
    const checkHidden = () => assert.ok(requests.filter(r => r.model === 'probe').every(r => !JSON.stringify(r.messages).includes(hiddenText)));
    checkHidden();
    const steps = requests.slice(before).filter(reviewRequest);
    assert.equal(steps.length, 3);
    console.log('PASS: all three cycle prompts ran once despite intervening participant replies');
    const interrupted = requests.length;
    holdReview = true;
    await type('/repeat-cycle 1 1 --yes', () => requests.slice(interrupted).some(reviewRequest));
    proc.kill();
    for (let i = 0; i < 100 && !exited; i++) await sleep(50);
    assert.ok(exited);
    holdReview = false;
    term.reset();
    start('--crash-probe', '--session', join(folder, sessions[0]));
    await waitFor(screen => screen.includes('probe') && screen.includes('Review this'));
    assert.equal(requests.slice(interrupted).filter(reviewRequest).length, 1);
    console.log('PASS: process restart before Main response does not submit the interrupted prompt');
    const afterMain = requests.length;
    holdParticipants = true;
    await type('/repeat-cycle 1 1 --yes', () => requests.slice(afterMain).some(r => r.model !== 'probe'));
    assert.equal(requests.slice(afterMain).filter(reviewRequest).length, 1);
    checkHidden();
    assert.ok(!(await readFile(join(folder, sessions[0]), 'utf8')).includes(hiddenText));
    console.log('PASS: hidden peer text absent from Main provider requests and saved session before and after restart');
    // Closing the pseudoterminal permits graceful settlement. Simulate a crash instead.
    process.kill(proc.pid, 'SIGKILL');
    proc.kill(); // Close the WinPTY agent as well.
    // node-pty 1.1.0 omits output worker disposal in its WinPTY kill path.
    proc._agent?._conoutSocketWorker?.dispose();
    for (let i = 0; i < 100 && !exited; i++) await sleep(50);
    assert.ok(exited);
    holdParticipants = false;
    const entries = (await readFile(join(folder, sessions[0]), 'utf8')).trim().split('\n').map(JSON.parse);
    const plan = entries.findLastIndex(e => e.customType === 'narada:cycle-plan-v1');
    assert.ok(plan >= 0);
    assert.ok(entries.slice(plan).some(e => e.message?.role === 'assistant' && e.message.stopReason === 'stop'));
    const progress = entries.slice(plan).filter(e => e.customType === 'narada:cycle-progress-v1');
    assert.deepEqual(progress.map(e => e.data), [{ id: entries[plan].data.id, completed: 1, phase: 'recipient', outcome: 'response', closed: false }]);
    console.log('PASS: Main response saved before participant work ends, conversation remains open');
  } else if (!paired && production) await native(); else if (!paired && !idleOnly) await routingProbe();
  if (!paired && production && !live && !stockDisplay) {
    await type(`/participants connect ${side}`, 'Connect side participants to native Pi?');
    await type('', 'Name for A (');
    await type('RestartProbe', 'RestartProbe [A]: Public instructions');
    proc.write('\x1b');
    await waitFor('Connected to Main');
    const folder = join(agent, 'sessions');
    const sessions = (await readdir(folder)).filter(name => name.endsWith('.jsonl'));
    assert.equal(sessions.length, 1);
    proc.kill();
    for (let i = 0; i < 100 && !exited; i++) await sleep(50);
    assert.ok(exited);
    term.reset();
    const before = requests.length;
    start('--session', join(folder, sessions[0]));
    await waitFor(primary.split('/').at(-1));
    await waitFor(screen => /╭─ Published by \[A\] Nova[^\n]*\n(?:│[^\n]*\n)*│ Side contribution 16/.test(screen));
    await type('/scheduler', '○ 1. Daily check');
    proc.write('\x1b');
    await waitFor(screen => !screen.includes('→ Add scheduled prompt'));
    console.log('PASS: scheduler creates a prompt and preserves pause across restart');
    await type('/participants', 'Participants · 1/10 · Connected');
    await waitFor('RestartProbe [A]');
    await waitFor('Configuration: Saved');
    await waitFor('Publishing');
    proc.write('\x1b[B'.repeat(5));
    await waitFor('→ Permissions');
    await type('', 'RestartProbe [A] · Files: Off');
    proc.write('\x1b[C');
    await waitFor('RestartProbe [A] · Tool results: Off');
    proc.write('\x1b');
    await waitFor('→ Permissions');
    assert.equal(requests.length, before);
    proc.write('\x1b');
    await waitFor(screen => !screen.includes('Participants · 1/10 · Connected'));
    await type('after restart', 'Side contribution ' + (requests.filter(r => r.model === 'first').length + 1));
    await waitFor(`Native response received ${requests.slice(0, before).filter(r => r.model === 'probe').length + 2}`);
    assert.deepEqual(requests.slice(before).map(r => r.model), ['probe', 'first', 'probe']);
    console.log('PASS: process restart restores active participants without replay');
    await type('/participants disconnect', 'Disconnect all participants?');
    await type('', 'Side participants disconnected');
    await type('/auto-compact', '→ This session: 45%');
    await waitFor('Mid-turn compaction: Off (Built-in)');
    await type('', '→ Set percentage');
    proc.write('\x1b[B'.repeat(3));
    await waitFor('→ Mid-turn compaction: Inherit (Off)');
    await type('', '→ On');
    await type('', 'Mid-turn compaction: On (This session)');
    proc.write('\x1b');
    await waitFor(screen => !screen.includes('→ This session: 45%'));
    const startIndex = requests.length;
    const modelIndex = requests.filter(r => r.model === 'probe').length;
    await type('mid-turn-test', `Native response received ${modelIndex + 3}`);
    assert.equal(requests.length, startIndex + 3);
    assert.match(JSON.stringify(requests[startIndex + 1].messages), /task is still in progress/);
    const continuation = requests[startIndex + 2].messages;
    assert.match(JSON.stringify(continuation), new RegExp(`Native response received ${modelIndex + 2}`));
    assert.equal(continuation.at(-1).role, 'tool');
    console.log('PASS: mid-turn compaction retains the tool result and continues Main');
    if (process.argv.includes('--scheduler')) {
      await type('/scheduler', '→ Add scheduled prompt');
      await type('', 'Schedule name');
      await type('Timed check', 'Prompt for Main');
      await type('Scheduled terminal probe', '→ Once');
      proc.write('\x1b[B');
      await type('', 'Minutes (1–525600)');
      await type('1', '→ Set number of runs');
      await type('', 'Number of runs (1–10000)');
      await type('1', 'Enable this schedule?');
      await type('', '● 2. Timed check');
      proc.write('\x1b');
      await waitFor(`Native response received ${modelIndex + 4}`, 1500);
      assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /Scheduled terminal probe/);
      await type('/scheduler', '✓ 2. Timed check');
      console.log('PASS: scheduler sends a timed prompt to Main and stops at its limit');
    }
  }
} finally {
  if (proc && !exited) {
    proc.kill();
    for (let i = 0; i < 100 && !exited; i++) await sleep(50);
  }
  term.dispose(); server.closeAllConnections(); server.close();
  if (!proc || exited) await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
