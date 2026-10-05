import assert from 'node:assert/strict';
import test from 'node:test';

import extension, { parseRepeatInvocation, repeatStopReason, transitionEventPointer } from '../extensions/repeat-turns.ts';

function createHarness() {
  const commands = new Map();
  const handlers = new Map();
  const sent = [];
  const entries = [];
  const notifications = [];
  const pi = {
    events: { on() {}, off() {}, emit() {} },
    on(name, handler) { handlers.set(name, handler); },
    appendEntry(type, data) { entries.push({ type, data }); },
    sendUserMessage(message) { sent.push(message); },
    registerCommand(name, options) { commands.set(name, options); },
  };
  extension(pi);
  const context = {
    mode: 'tui',
    cwd: 'C:/Users/andrey/src/narada',
    isIdle: () => true,
    abort() {},
    ui: {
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
    assert.match(harness.notifications.at(-1).message, /Usage: \/notify-on-agent-end on\\|off/);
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
    await harness.commands.get('repeat-then-notify').handler('2 test prompt', harness.context);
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
