import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import registerThreshold from '../extensions/on-context-threshold.ts';

import extension, { parseRepeatCycleInvocation, parseRepeatInvocation, repeatStopReason, transitionEventPointer } from '../extensions/repeat-turns.ts';

function createHarness(events = { on() {}, off() {}, emit() {} }, library) {
  const commands = new Map();
  const handlers = new Map();
  const sent = [];
  const entries = [];
  const notifications = [];
  const pi = {
    events,
    getCommands: () => [...commands.keys()].map(name => ({ name })),
    on(name, handler) { handlers.set(name, handler); },
    appendEntry(type, data) { entries.push({ type, data }); },
    sendUserMessage(message) { sent.push(message); },
    registerCommand(name, options) { commands.set(name, options); },
  };
  extension(pi, library);
  const context = {
    mode: 'tui', hasUI: true,
    cwd: 'C:/Users/andrey/src/narada',
    isIdle: () => true,
    abort() {},
    ui: {
      select: (_, options) => options.find(x => ['Start', 'Resume', 'Restart', 'Close'].includes(x)),
      setStatus() {},
      notify(message, level) { notifications.push({ message, level }); },
    },
  };
  return { commands, handlers, sent, entries, notifications, context };
}

async function completeIteration(harness, text) {
  await harness.handlers.get('agent_start')({}, harness.context);
  await harness.handlers.get('message_end')({
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }, harness.context);
  await harness.handlers.get('agent_settled')({}, harness.context);
  await new Promise(resolve => setImmediate(resolve));
}

test('repeat invocation accepts explicit count plus prompt or one text argument with exactly one integer', () => {
  assert.deepEqual(parseRepeatInvocation('3 inspect the conjecture'), {
    total: 3,
    prompt: 'inspect the conjecture',
  });
  assert.deepEqual(parseRepeatInvocation('inspect the conjecture 3 times'), {
    total: 3,
    prompt: 'inspect the conjecture 3 times',
  });
  assert.equal(parseRepeatInvocation('inspect 3 and compare 4'), null);
  assert.equal(parseRepeatInvocation('inspect version2'), null);
  assert.equal(parseRepeatInvocation(''), null);
});

test('inline compaction choices preserve counts, stop at the prompt and exclude no-op intervals', () => {
  const { commands } = createHarness();
  for (const name of ['repeat', 'repeat-then-notify', 'repeat-cycle']) {
    const complete = commands.get(name).getArgumentCompletions;
    const counts = name === 'repeat-cycle' ? '4 5' : '20';
    const choices = complete(counts + ' ');
    const preset = choices.find(c => c.label === '--compact-every 5');
    assert.equal(preset.value, counts + ' --compact-every 5' + (name === 'repeat-cycle' ? '' : ' '));
    assert.match(preset.description, /3 compactions$/);
    assert.ok(!choices.some(c => c.label === '--compact-every 20'));
    assert.equal(complete(counts + ' Continue'), null);
    if (name !== 'repeat-then-notify') {
      assert.equal(complete(counts + ' --compact-every 5 ')[0].value, counts + ' --compact-every 5 --notify ');
      assert.ok(complete(counts + ' --notify ').every(c => c.value.startsWith(counts + ' --notify --compact-every ')));
    }
    assert.equal(complete(counts + ' --notify --compact-every 5 '), null);
    assert.equal(complete('1 ')?.length ?? 0, name === 'repeat' ? 1 : 0);
    assert.equal(complete('201 '), null);
  }
});

test('setup prepares an editable command, supports custom intervals, and never dispatches', async () => {
  const h = createHarness();
  h.context.hasUI = true;
  h.context.sessionManager = { getSessionId: () => 'here' };
  let editor = '', inputs, selection;
  Object.assign(h.context.ui, {
    input: async () => inputs.shift(),
    select: async (_, labels) => {
      const step = selection.shift();
      assert.ok(step);
      return labels.find(l => l.startsWith(step));
    },
    getEditorText: () => editor,
    setEditorText: text => { editor = text; },
  });
  for (const [name, answers, option, expected] of [
    ['repeat', ['20'], ['--notify', 'On', '--compact', 'Every 5', 'Insert'], '/repeat 20 --notify --compact-every 5 '],
    ['repeat-then-notify', ['4'], ['--compact', 'No scheduled', 'Insert'], '/repeat-then-notify 4 '],
    ['repeat-then-notify', ['4'], ['--notify', 'Off', 'Insert'], '/repeat 4 '],
    ['repeat-cycle', ['3', '5', '15', '7'], ['--compact', 'Custom', '--notify', 'On', 'Insert'], '/repeat-cycle 3 5 --notify --compact-every 7'],
    ['repeat', ['1'], ['--notify', 'cancel', 'Insert'], '/repeat 1 '],
    ['repeat', ['1', '6'], ['--compact', 'Every 2', 'Insert'], '/repeat 6 --compact-every 2 '],
    ['repeat-cycle', ['1', '1', '6'], ['--notify', 'On', '--compact', 'Every 2', 'Insert'], '/repeat-cycle 1 6 --notify --compact-every 2'],
    ['repeat', ['10'], ['cancel'], ''],
    ['repeat-cycle', ['2', undefined], [], ''],
    ['repeat', ['3', undefined], ['--notify', 'On', 'Insert', 'Insert'], '/repeat 3 --notify '],
  ]) {
    editor = '';
    inputs = [...answers, 'inspect this'];
    selection = name === 'repeat-cycle' ? ['Use recent prompts', ...option] : option;
    await h.commands.get(name).handler('', h.context);
    assert.equal(editor, expected.endsWith(' ') ? expected + 'inspect this' : expected);
  }
  for (const args of ['3', '3 --notify', '3 --compact-every 1', '3 --notify --compact-every 1']) {
    editor = '';
    inputs = ['inspect this'];
    await h.commands.get('repeat').handler(args, h.context);
    assert.equal(editor, `/repeat ${args} inspect this`);
  }
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.entries, []);
});

test('both flags work in either order and stay out of the prompt', async () => {
  for (const flags of ['--notify --compact-every 2', '--compact-every 2 --notify']) {
    const h = createHarness();
    await h.commands.get('repeat').handler(`6 ${flags} inspect`, h.context);
    assert.equal(h.entries.at(-1).data.notifyOnFinish, true);
    assert.equal(h.entries.at(-1).data.prompt, 'inspect');
    assert.deepEqual(parseRepeatCycleInvocation(`2 3 ${flags}`), { count: 2, total: 6, compactEvery: 2, notifyOnFinish: true });
  }
  for (const flags of ['--notify --notify', '--notify=off', '--compact-every 2 --notify --compact-every 3']) {
    assert.equal(parseRepeatInvocation(`6 ${flags} inspect`), null);
  }
});

test('compaction requires a bounded integer and does not enter the prompt', () => {
  assert.deepEqual(parseRepeatInvocation('5 --compact-every 2 test 3'), { total: 5, compactEvery: 2, prompt: 'test 3' });
  assert.deepEqual(parseRepeatCycleInvocation('2 3 --compact-every 1'), { count: 2, total: 6, compactEvery: 1 });
  for (const n of ['0', '-1', '1.5', '201', 'no', '1 --compact-every 2']) {
    assert.equal(parseRepeatInvocation(`3 --compact-every ${n} test`), null);
    assert.equal(parseRepeatCycleInvocation(`2 3 --compact-every ${n}`), null);
  }
  assert.equal(parseRepeatInvocation('3 --compact-every 1'), null);
});

test('wait for each scheduled compaction, not after the final turn', async () => {
  const h = createHarness();
  const calls = [];
  h.context.compact = options => calls.push(options);
  await h.commands.get('repeat-then-notify').handler('6 --compact-every 2 inspect', h.context);
  for (let i = 1; i <= 6; i++) {
    assert.equal(h.sent.length, i);
    assert.doesNotMatch(h.sent.at(-1), /compact-every/);
    await completeIteration(h, 'working');
    if (i === 2 || i === 4) {
      await h.handlers.get('agent_settled')({}, h.context);
      assert.equal(h.sent.length, i);
      assert.equal(calls.length, i / 2);
      calls.at(-1).onComplete({});
    }
  }
  assert.equal(calls.length, 2);
  assert.match(h.notifications.at(-1).message, /completed/);
});

test('Ctrl+Q queues only the compact command and shares a scheduled repeat compaction', async () => {
  const h = createHarness();
  const calls = [];
  h.context.compact = options => calls.push(options);
  const input = (text, streamingBehavior = 'followUp') => h.handlers.get('input')({ source: 'interactive', text, streamingBehavior }, h.context);
  assert.equal(input('ordinary follow-up'), undefined);
  assert.equal(input('/compact-other'), undefined);
  assert.equal(input('/compact', 'steer'), undefined);
  await h.commands.get('repeat').handler('2 --compact-every 1 work', h.context);
  assert.deepEqual(input('/compact'), { action: 'handled' });
  assert.equal(calls.length, 0);
  await completeIteration(h, 'working');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].customInstructions, undefined);
  assert.equal(h.sent.length, 1);
  calls[0].onComplete({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sent.length, 2);
  await completeIteration(h, 'working');
  assert.equal(calls.length, 1);
});

test('small sessions skip compaction and retry at the next interval', async () => {
  const h = createHarness();
  const branch = [];
  h.context.sessionManager = { getBranch: () => branch };
  const calls = [];
  h.context.compact = options => calls.push(options);
  await h.commands.get('repeat').handler('3 --compact-every 1 work', h.context);
  branch.push({ id: 'a', parentId: null, type: 'message', message: { role: 'user', content: 'short' } });
  await completeIteration(h, 'working');
  assert.equal(calls.length, 0);
  assert.equal(h.sent.length, 2);
  branch.push({ id: 'b', parentId: 'a', type: 'message', message: { role: 'user', content: 'x'.repeat(200000) } });
  await completeIteration(h, 'working');
  assert.equal(calls.length, 1);
  calls[0].onError(Error('Nothing to compact (session too small)'));
  assert.equal(h.sent.length, 3);
  await completeIteration(h, 'working');
  assert.match(h.notifications.at(-1).message, /completed/);
});

test('compaction failure stops the queue and stale callbacks cannot restart a run', async () => {
  for (const action of ['error', 'throw', 'cancel', 'replace', 'stop']) {
    const events = new EventEmitter(), results = [];
    events.on('narada:repeat-result', r => results.push(r.status));
    const h = createHarness(events);
    let cb;
    h.context.compact = options => { cb = options; if (action === 'throw') throw Error('provider unavailable'); };
    await h.commands.get('repeat').handler('3 --compact-every 1 work', h.context);
    await completeIteration(h, action === 'stop' ? 'done [REPEAT_STOP]' : 'work');
    if (action === 'error') cb.onError(Error('provider unavailable'));
    if (action === 'cancel') await h.commands.get('repeat-cancel').handler('', h.context);
    if (action === 'replace') await h.commands.get('repeat').handler('2 new', h.context);
    if (action === 'stop') assert.equal(cb, undefined);
    cb?.onComplete({});
    assert.equal(h.sent.length, action === 'replace' ? 2 : 1);
    if (action === 'throw' || action === 'error') {
      assert.deepEqual(results, ['failed']);
      assert.match(h.notifications.at(-1).message, /compaction failed: provider unavailable/);
    }
  }
});

test('delivery failures do not stop repeat; repeat-then-notify stays private and cycles share each step', async () => {
  const events = new EventEmitter(), h = createHarness(events), shared = [];
  events.on('narada:repeat-dispatch', dispatch => {
    if (dispatch.prompt === undefined) return;
    shared.push(dispatch.prompt);
    dispatch.settle = async () => { throw Error('delivery failed'); };
  });
  await h.commands.get('repeat').handler('2 check', h.context);
  await completeIteration(h, 'working');
  await completeIteration(h, 'done');
  assert.equal(h.sent.length, 2);
  assert.ok(h.notifications.some(n => n.message.includes('delivery failed')));
  await h.commands.get('repeat-then-notify').handler('1 notify', h.context);
  await completeIteration(h, 'done');
  await h.handlers.get('input')({ source: 'interactive', text: 'previous' }, h.context);
  await h.commands.get('repeat-cycle').handler('1 1', h.context);
  await completeIteration(h, 'done');
  assert.equal(h.sent.length, 4);
  assert.deepEqual(shared, ['check', 'check', 'previous']);
});

test('cycle counts each replayed prompt, not groups of prompts', async () => {
  const h = createHarness();
  for (const text of ['first', 'second']) await h.handlers.get('input')({ source: 'interactive', text }, h.context);
  const calls = [];
  h.context.compact = options => calls.push(options);
  await h.commands.get('repeat-cycle').handler('2 2 --compact-every 1', h.context);
  for (let i = 0; i < 4; i++) {
    await completeIteration(h, 'working');
    if (i < 3) calls[i].onComplete({});
  }
  assert.equal(calls.length, 3);
  assert.deepEqual(h.sent, ['first', 'second', 'first', 'second']);
});

test('repeat-cycle snapshots eligible inputs and replays them in order', async () => {
  const h = createHarness();
  const input = (text, source = 'interactive') => h.handlers.get('input')({ text, source }, h.context);
  await input('first');
  await input('/not-a-prompt');
  await input('second');
  await input('injected', 'extension');
  await h.commands.get('repeat-cycle').handler('2 2', h.context);
  await input('later');
  for (let i = 0; i < 4; i++) await completeIteration(h, 'done');
  assert.deepEqual(h.sent, ['first', 'second', 'first', 'second']);
});

function cycleSession(branch = [], library, events) {
  const h = createHarness(events, library);
  h.context.sessionManager = { getSessionId: () => 'here', getBranch: () => [...branch, ...h.entries.map(({type, data}) => ({ type: 'custom', customType: type, data }))] };
  h.command = (name, args = '') => h.commands.get(`repeat-${name}`).handler(args, h.context);
  h.input = (text, source = 'interactive', images) => h.handlers.get('input')({ text, source, images }, h.context);
  h.reopen = async () => {
    await h.handlers.get('session_shutdown')({}, h.context);
    const next = cycleSession(structuredClone(h.context.sessionManager.getBranch()), library);
    await next.handlers.get('session_start')({}, next.context);
    return next;
  };
  return h;
}

for (const closed of [false, true]) test(`read legacy cycle status without replay or migration (closed: ${closed})`, async () => {
  const id = 'old-plan';
  const branch = [
    { type: 'custom', customType: 'narada:cycle-plan-v1', data: {
      id, prompts: ['first', 'second'], total: 4, compactEvery: 0, notify: false, completed: 0, closed: false,
    } },
    { type: 'custom', customType: 'narada:cycle-progress-v1', data: { id, completed: 3, closed } },
  ];
  const before = structuredClone(branch), h = cycleSession(branch);
  const screens = [];
  h.context.hasUI = true;
  h.context.mode = 'tui';
  h.context.ui.select = async title => { screens.push(title); return 'Close'; };
  await h.handlers.get('session_start')({}, h.context);
  await h.command('status');
  assert.match(h.notifications.at(-1).message, closed ? /Cycle stopped/ : /Interrupted cycle/);
  assert.match(screens.at(-1), /3\/4 completed\nCycle 2\/2 · Prompt 2\/2/);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.context.sessionManager.getBranch(), before);
});

for (const phase of ['Main', 'participant work', 'queued input', 'scheduled compaction']) {
  test(`branch switch during ${phase} prevents a stale repeat dispatch`, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const events = new EventEmitter(), h = cycleSession([], undefined, events);
    const work = Promise.withResolvers();
    let compaction, queued = false;
    h.context.compact = options => { compaction = options; };
    h.context.hasPendingMessages = () => queued;
    await h.input('first'); await h.input('second');
    await h.command('cycle', phase === 'scheduled compaction' ? '2 1 --compact-every 1' : '2 1');
    if (phase === 'scheduled compaction') {
      // Make the old branch large enough to start compaction.
      h.context.sessionManager.getBranch = () => ['first', 'x'.repeat(120000)].map((content, i) => ({
        type: 'message', id: String(i), parentId: i ? '0' : null, message: { role: 'user', content, timestamp: i },
      }));
    }
    if (phase === 'participant work') events.emit('narada:participant-work', work.promise);
    queued = phase === 'queued input';
    if (phase === 'Main') await h.handlers.get('agent_start')({}, h.context);
    else await completeIteration(h, 'done');
    if (phase === 'scheduled compaction') assert.ok(compaction);
    assert.deepEqual(h.sent, ['first']);
    h.context.sessionManager.getBranch = () => [];
    await h.handlers.get('session_tree')({ oldLeafId: 'old', newLeafId: 'new' }, h.context);
    const boundary = h.entries.length;
    queued = false;
    work.resolve();
    compaction?.onComplete({});
    if (phase === 'Main') {
      await h.handlers.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] } }, h.context);
      await h.handlers.get('agent_settled')({}, h.context);
    }
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(30000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.sent, ['first']);
    assert.equal(h.entries.slice(boundary).some(e => e.type === 'narada:cycle-progress-v1'), false);
  });
}

test('the last response does not close the conversation with queued Main input', async () => {
  const h = cycleSession();
  await h.input('final');
  await h.command('cycle', '1 1');
  h.context.hasPendingMessages = () => true;
  await completeIteration(h, 'done');
  const progress = () => h.entries.filter(e => e.type === 'narada:cycle-progress-v1');
  assert.deepEqual(progress().map(e => [e.data.phase, e.data.completed, e.data.closed]), [['recipient', 1, false]]);
  h.context.hasPendingMessages = () => false;
  await completeIteration(h, 'queued reply');
  assert.deepEqual(progress().map(e => [e.data.phase, e.data.completed, e.data.closed]), [['recipient', 1, false], ['conversation', 1, true]]);
  assert.deepEqual(h.sent, ['final']);
});

test('a stop marker still waits for the queued conversation and prevents another step', async () => {
  const h = cycleSession();
  await h.input('same'); await h.command('cycle', '1 2');
  h.context.hasPendingMessages = () => true;
  await completeIteration(h, 'done [REPEAT_STOP]');
  const records = () => h.entries.filter(e => e.type === 'narada:cycle-progress-v1').map(e => e.data);
  assert.deepEqual(records().map(c => c.phase), ['recipient']);
  h.context.hasPendingMessages = () => false;
  await completeIteration(h, 'follow-up');
  assert.deepEqual(records().map(c => c.phase), ['recipient', 'conversation', 'stopped']);
  assert.deepEqual(h.sent, ['same']);
});

test('tool text and a provider error do not count as a final response', async () => {
  const h = cycleSession();
  await h.input('test'); await h.command('cycle', '1 1');
  await h.handlers.get('agent_start')({}, h.context);
  const messages = ['toolUse', 'error'].map(stopReason => ({ role: 'assistant', stopReason, content: [{ type: 'text', text: 'partial' }] }));
  for (const message of messages) await h.handlers.get('message_end')({ message }, h.context);
  await h.handlers.get('agent_end')({ messages }, h.context);
  await h.handlers.get('agent_settled')({}, h.context);
  assert.equal(h.entries.some(e => e.type === 'narada:cycle-progress-v1'), false);
});

test('a cycle waits for intervening participant work and advances exactly once', async () => {
  const events = new EventEmitter();
  const h = cycleSession([], undefined, events);
  const statuses = [];
  h.context.ui.setStatus = (_, value) => statuses.push(value);
  await h.input('first'); await h.input('second');
  await h.command('cycle', '2 1');
  const work = Promise.withResolvers();
  events.emit('narada:participant-work', work.promise);
  await completeIteration(h, 'ok');
  assert.deepEqual(h.sent, ['first']);
  assert.match(statuses.at(-1), /Waiting for participant work/);
  work.resolve();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(h.sent, ['first', 'second']);
  await completeIteration(h, 'done');
});

test('the idle monitor recovers a missed wake from a saved checkpoint without replay', async t => {
  // Hold the normal 250 ms wake. Only the independent monitor can advance.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = cycleSession();
  await h.input('first'); await h.input('second');
  await h.command('cycle', '2 1');
  h.context.hasPendingMessages = () => true;
  await completeIteration(h, 'ok');
  assert.deepEqual(h.sent, ['first']);
  t.mock.timers.tick(30000);
  assert.deepEqual(h.sent, ['first']);
  h.context.hasPendingMessages = () => false;
  t.mock.timers.tick(15000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.sent, ['first', 'second']);
  await completeIteration(h, 'done');
});

test('an unconfirmed dispatch pauses only after sustained idle and remains resumable', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = cycleSession();
  await h.input('first'); await h.input('second');
  await h.command('cycle', '2 1');
  h.context.isIdle = () => false;
  t.mock.timers.tick(30000);
  assert.equal(h.entries.at(-1).data.active, true);
  h.context.isIdle = () => true;
  t.mock.timers.tick(15000);
  assert.equal(h.entries.at(-1).data.active, false);
  assert.match(h.notifications.at(-1).message, /unconfirmed.*repeat-resume/);
  assert.deepEqual(h.sent, ['first']);
  await h.command('resume');
  assert.deepEqual(h.sent, ['first', 'first']);
  await h.command('cancel');
});

test('only started operator submissions count when Pi supplies receipts', async () => {
  const h = cycleSession(), receipt = {};
  for (const [text, submissionReceipt] of [['go', receipt], ['withdrawn', {}]]) {
    await h.handlers.get('input')({ source: 'interactive', text, submissionReceipt }, h.context);
  }
  const start = submissionReceipt => h.handlers.get('message_start')({ message: { role: 'user' }, submissionReceipt }, h.context);
  await start({}); await start(receipt); await start(receipt);
  await h.command('cycle', '2 1'); assert.deepEqual(h.sent, []);
  await h.command('cycle', '1 1'); assert.deepEqual(h.sent, ['go']);
});

test('a failed automatic compaction stops the cycle and preserves the next step', async () => {
  const h = cycleSession(); await h.input('first'); await h.input('second');
  await h.command('cycle', '2 1'); h.context.isIdle = () => false;
  await completeIteration(h, 'ok');
  await h.handlers.get('session_compact_failed')({ reason: 'threshold', errorMessage: 'offline' }, h.context);
  assert.equal(h.entries.at(-1).data.active, false);
  const next = await h.reopen(); await next.command('resume'); assert.deepEqual(next.sent, ['second']);
});

test('Grothendieck: compaction after step 3 does not stall or rotate the next selection', async () => {
  const h = cycleSession([{ type: 'message', message: { role: 'user', content: 'unknown legacy source' } }]);
  const prompts = ['question', 'search', 'deeper', 'try', 'try more'];
  for (const text of prompts) await h.input(text);
  await h.input('scheduled', 'extension'); await h.input('/repeat-cycle 5 1'); await h.input('image', 'interactive', [{}]);
  await h.command('cycle', '6 1'); assert.deepEqual(h.sent, []);
  await h.command('cycle', '5 1');
  for (let i = 0; i < 3; i++) {
    await h.input(h.sent[i], 'extension');
    if (i === 2) h.context.isIdle = () => false;
    await completeIteration(h, 'done');
  }
  assert.deepEqual(h.sent, prompts.slice(0, 3));
  await h.handlers.get('session_compact')({}, h.context);
  h.context.isIdle = () => true;
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(h.sent, prompts.slice(0, 4));
  await completeIteration(h, 'done'); await completeIteration(h, 'done');
  await h.command('cycle', '5 2 --yes');
  for (let i = 0; i < 10; i++) await completeIteration(h, 'done');
  assert.deepEqual(h.sent, [...prompts, ...prompts, ...prompts]);
});

function sequenceDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-sequences-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('create a sequence without history, edit the order, review and run twice', async t => {
  const library = sequenceDir(t), h = cycleSession([], library);
  const steps = ['Create sequence', 'Add prompt', 'Add prompt', 'Add prompt', '3. drop', 'Remove',
    '2. first', 'Move up', '2. second', 'Edit', 'Continue to options', '--notify', 'On', 'Review sequence', 'Start'];
  const texts = ['second', 'first', 'drop', 'second\nline'];
  const counts = ['Checks', '101', '2'];
  h.context.ui.input = () => counts.shift();
  h.context.ui.editor = () => texts.shift();
  h.context.ui.select = (_, rows) => {
    assert.deepEqual(h.sent, []);
    const step = steps.shift();
    if (step === 'Start') assert.deepEqual(rows.slice(0, 2), ['1. first', '2. second line']);
    const choice = rows.find(row => row.startsWith(step));
    assert.ok(choice, `${step} missing from ${rows}`);
    return choice;
  };
  await h.command('cycle');
  assert.equal(steps.length, 0);
  for (let i = 0; i < 4; i++) await completeIteration(h, 'ok');
  assert.deepEqual(h.sent, ['first', 'second\nline', 'first', 'second\nline']);
});

test('cancel review without dispatch, then open the saved plan in a different chat', async t => {
  const library = sequenceDir(t), h = cycleSession([], library);
  const steps = ['Create sequence', 'Add prompt', 'Add prompt', 'Add prompt', 'Continue to options', 'Review sequence', 'Cancel'];
  const texts = ['  ', '/quit', 'valid'];
  h.context.ui.editor = () => texts.shift();
  const answers = ['Test sequence', '3'];
  h.context.ui.input = () => answers.shift();
  h.context.ui.select = (_, rows) => {
    if (rows.includes('Start')) assert.deepEqual(rows, ['1. valid', 'Number of cycles: 3', 'Start', 'Cancel']);
    return steps.shift();
  };
  await h.command('cycle');
  assert.equal(steps.length, 0);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.entries, []);
  const other = cycleSession([], library);
  other.context.sessionManager.getSessionId = () => 'another';
  other.context.cwd = tmpdir();
  const actions = ['Saved sequences', '1. Test sequence · 1 prompt × 3 cycles', 'Review and run', 'Start'];
  other.context.ui.select = (_, rows) => {
    const next = actions.shift();
    assert.ok(rows.includes(next));
    return next;
  };
  await other.command('cycle');
  for (let i = 0; i < 3; i++) await completeIteration(other, 'done');
  assert.deepEqual(other.sent, ['valid', 'valid', 'valid']);
});

test('review changes the cycle count for the whole sequence before starting', async () => {
  const h = cycleSession();
  for (const prompt of ['first', 'second', 'third']) await h.input(prompt);
  const answers = ['67', '1.5', undefined, '2'];
  h.context.ui.input = title => {
    assert.match(title, /1–66/);
    return answers.shift();
  };
  h.context.ui.select = (title, rows) => {
    assert.deepEqual(h.sent, []);
    if (answers.length) {
      assert.ok(rows.includes('Number of cycles: 1'));
      return 'Number of cycles: 1';
    }
    assert.match(title, /3 prompts × 2 cycles · 0\/6 completed/);
    assert.ok(rows.includes('Number of cycles: 2'));
    return 'Start';
  };
  await h.command('cycle', '3 1');
  for (let i = 0; i < 6; i++) await completeIteration(h, 'done');
  assert.deepEqual(h.sent, ['first', 'second', 'third', 'first', 'second', 'third']);
});

test('a failed sequence save reports the problem and never starts a run', async t => {
  const h = cycleSession([], join(sequenceDir(t), 'invalid\0path'));
  const steps = ['Create sequence', 'Add prompt'];
  h.context.ui.select = () => steps.shift();
  h.context.ui.input = () => 'Draft';
  h.context.ui.editor = () => 'first';
  await h.command('cycle');
  assert.match(h.notifications.at(-1).message, /Cycle not started/);
  assert.deepEqual(h.sent, []);
});

test('sequence autosaves before options and can be removed from the profile', async t => {
  const library = sequenceDir(t), h = cycleSession([], library);
  const steps = ['Create sequence', 'Add prompt', undefined];
  h.context.ui.select = () => steps.shift();
  h.context.ui.input = () => 'Draft';
  h.context.ui.editor = () => 'first';
  await h.command('cycle');
  const other = cycleSession([], library);
  other.context.ui.confirm = () => true;
  const choices = ['Saved sequences', '1. Draft', 'Delete'];
  other.context.ui.select = (_, rows) => { const prefix = choices.shift(); return rows.find(row => row.startsWith(prefix)); };
  await other.command('cycle');
  assert.equal(choices.length, 0);
  assert.match(other.notifications.at(-1).message, /No saved sequences/);
  assert.deepEqual(other.sent, []);
});

test('review, cancel, edit and skip review; restart preserves exact sequence across new input and reload', async () => {
  const h = cycleSession();
  await h.input('duplicate'); await h.input('duplicate');
  h.context.ui.select = (_, rows) => { assert.deepEqual(rows.slice(0, 2), ['1. duplicate', '2. duplicate']); return 'Cancel'; };
  await h.command('cycle', '2 1'); assert.deepEqual(h.sent, []);
  const choices = ['2. duplicate', 'Start'];
  h.context.ui.select = () => choices.shift(); h.context.ui.editor = () => 'edited';
  await h.command('cycle', '2 1'); await completeIteration(h, 'ok'); await completeIteration(h, 'ok');
  await h.input('later');
  const next = await h.reopen();
  await next.command('resume'); assert.deepEqual(next.sent, []);
  next.context.ui.select = () => assert.fail('unexpected review');
  await next.command('restart', '--yes'); await completeIteration(next, 'ok'); await completeIteration(next, 'ok');
  assert.deepEqual(next.sent, ['duplicate', 'edited']);
  assert.equal(parseRepeatCycleInvocation('2 1 --yes --yes'), null);
  assert.equal(parseRepeatCycleInvocation('2 1 --yes --notify --compact-every 1').yes, true);
});

test('restart recovery retries only the unconfirmed step, never runs automatically, respects cancel', async () => {
  const h = cycleSession();
  await h.input('one'); await h.input('two');
  await h.command('cycle', '2 2'); await completeIteration(h, 'done');
  assert.deepEqual(h.sent, ['one', 'two']);
  const next = await h.reopen(); assert.deepEqual(next.sent, []);
  await next.command('status'); await next.command('resume');
  for (let i = 0; i < 3; i++) await completeIteration(next, 'ok');
  assert.deepEqual(next.sent, ['two', 'one', 'two']);
  await next.command('restart'); await next.command('cancel');
  const closed = await next.reopen(); await closed.command('resume'); assert.deepEqual(closed.sent, []);
});

test('cancelling while automatic compaction is busy prevents a delayed dispatch', async () => {
  const h = cycleSession(); await h.input('go'); await h.command('cycle', '1 2');
  h.context.isIdle = () => false; await completeIteration(h, 'ok'); await h.command('cancel');
  h.context.isIdle = () => true;
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(h.sent, ['go']);
  assert.equal(h.entries.at(-1).data.active, false);
});

test('a due threshold runs between cycle iterations in either handler order', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cycle-threshold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const thresholdFirst of [true, false]) {
    const events = new EventEmitter();
    const h = createHarness(events);
    const handlers = new Map();
    let command, followUp;
    registerThreshold({ events, on: (name, handler) => handlers.set(name, handler),
      registerCommand: (_, options) => { command = options.handler; }, appendEntry() {},
      sendMessage: message => { followUp = message; h.sent.push(message.content); },
    }, join(dir, `${thresholdFirst}.json`));
    h.context.getContextUsage = () => ({ percent: 95 });
    await command('add ledger 90 report', h.context);
    const repeatSettle = h.handlers.get('agent_settled');
    h.handlers.set('agent_settled', async (event, ctx) => {
      if (thresholdFirst) handlers.get('agent_settled')(event, ctx);
      await repeatSettle(event, ctx);
      if (!thresholdFirst) handlers.get('agent_settled')(event, ctx);
    });
    await h.handlers.get('input')({ text: 'cycle prompt', source: 'interactive' }, h.context);
    await h.commands.get('repeat-cycle').handler('1 2', h.context);
    await completeIteration(h, 'done');
    assert.deepEqual(h.sent, ['cycle prompt', 'report']);
    handlers.get('agent_end')({ messages: [{ ...followUp, role: 'custom' }, { role: 'assistant', stopReason: 'stop' }] });
    await h.handlers.get('agent_settled')({}, h.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.sent, ['cycle prompt', 'report', 'cycle prompt']);
  }
});

test('single-text repeat invocation dispatches the extracted count', async () => {
  const harness = createHarness();
  await harness.commands.get('repeat').handler('inspect the conjecture 2 times', harness.context);
  assert.equal(harness.sent.length, 1);
  assert.match(harness.sent[0], /Iteration 1 of 2/);
  assert.match(harness.sent[0], /inspect the conjecture 2 times/);
});

test('repeat stop marker accepts a final inline marker but rejects trailing text', () => {
  assert.equal(repeatStopReason('blocked [REPEAT_STOP]'), 'agent requested stop');
  assert.equal(repeatStopReason('blocked [REPEAT_STOP reason="no executable continuation"]'), 'no executable continuation');
  assert.equal(repeatStopReason('blocked [REPEAT_STOP]\npostscript'), null);
});

test('transition event pointers reject admission status placeholders', () => {
  assert.equal(transitionEventPointer('LEAF_UPDATE: leaf | resolved | graph=admitted'), '');
  assert.equal(transitionEventPointer('LEAF_UPDATE: leaf | resolved | graph=unavailable'), '');
  assert.equal(
    transitionEventPointer('LEAF_UPDATE: leaf | resolved | graph=ev-000000013972-06ad2f6c-f6b3-4866-a56c-2ed8f2572bf6'),
    'ev-000000013972-06ad2f6c-f6b3-4866-a56c-2ed8f2572bf6',
  );
});

test('agent-end bell is opt-in and controlled for the current extension process', async () => {
  const harness = createHarness();
  let bellCount = 0;
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk, ...rest) {
    if (chunk === '\u0007') {
      bellCount += 1;
      return true;
    }
    return originalWrite.call(this, chunk, ...rest);
  };
  try {
    await harness.handlers.get('agent_end')({ messages: [] }, harness.context);
    assert.equal(bellCount, 0);
    await harness.commands.get('notify-on-agent-end').handler('on', harness.context);
    await harness.handlers.get('agent_end')({ messages: [] }, harness.context);
    assert.equal(bellCount, process.platform === 'win32' ? 1 : 0);
    await harness.commands.get('notify-on-agent-end').handler('off', harness.context);
    await harness.handlers.get('agent_end')({ messages: [] }, harness.context);
    assert.equal(bellCount, process.platform === 'win32' ? 1 : 0);
    await harness.commands.get('notify-on-agent-end').handler('', harness.context);
    assert.equal(harness.notifications.at(-1).message, 'Agent-end terminal bell on.');
    await harness.commands.get('notify-on-agent-end').handler('', harness.context);
    assert.equal(harness.notifications.at(-1).message, 'Agent-end terminal bell off.');
    await harness.commands.get('notify-on-agent-end').handler('invalid', harness.context);
    assert.match(harness.notifications.at(-1).message, /Usage:/);
  } finally {
    process.stdout.write = originalWrite;
  }
});

test('repeat stop marker prevents the next iteration', async () => {
  const harness = createHarness();
  await harness.commands.get('repeat').handler('3 test prompt', harness.context);
  assert.equal(harness.sent.length, 1);

  await completeIteration(harness, 'result [REPEAT_STOP]');

  assert.equal(harness.sent.length, 1);
  assert.equal(harness.entries.at(-1).data.active, false);
  assert.match(harness.notifications.at(-1).message, /Repeat stopped: agent requested stop/);
});

test('agent_end fallback observes a stop marker before agent_settled', async () => {
  const harness = createHarness();
  await harness.commands.get('repeat').handler('3 test prompt', harness.context);
  await harness.handlers.get('agent_start')({}, harness.context);
  await harness.handlers.get('agent_end')({
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'result [REPEAT_STOP]' }] }],
  }, harness.context);
  await harness.handlers.get('agent_settled')({}, harness.context);

  assert.equal(harness.sent.length, 1);
  assert.equal(harness.entries.at(-1).data.active, false);
});

test('repeat-then-notify emits once after the complete repeat sequence', async () => {
  const harness = createHarness();
  assert.ok(harness.commands.has('repeat'));
  assert.ok(harness.commands.has('repeat-then-notify'));

  let bellCount = 0;
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk, ...rest) {
    if (chunk === '\u0007') {
      bellCount += 1;
      return true;
    }
    return originalWrite.call(this, chunk, ...rest);
  };
  try {
    harness.context.isIdle = () => false;
    harness.context.abort = () => assert.fail('queued repeat must not abort the current run');
    await harness.commands.get('repeat-then-notify').handler('2 test prompt', harness.context);
    assert.equal(harness.sent.length, 0);
    harness.context.isIdle = () => true;
    await harness.handlers.get('agent_settled')({}, harness.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.sent.length, 1);

    await completeIteration(harness, 'first result');
    assert.equal(harness.sent.length, 2);
    assert.equal(bellCount, 0);

    await completeIteration(harness, 'second result');
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.equal(bellCount, process.platform === 'win32' ? 1 : 0);
  assert.match(harness.notifications.at(-1).message, /Repeat stopped: completed/);
  assert.equal(harness.entries.at(-1).data.active, false);
  assert.equal(harness.entries.at(-1).data.notifyOnFinish, false);
});

test('ordinary repeat does not arm the completion notification', async () => {
  const harness = createHarness();
  let bellCount = 0;
  const originalWrite = process.stdout.write;
  process.stdout.write = function (chunk, ...rest) {
    if (chunk === '\u0007') {
      bellCount += 1;
      return true;
    }
    return originalWrite.call(this, chunk, ...rest);
  };
  try {
    await harness.commands.get('repeat').handler('1 test prompt', harness.context);
    await completeIteration(harness, 'result');
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(bellCount, 0);
});
