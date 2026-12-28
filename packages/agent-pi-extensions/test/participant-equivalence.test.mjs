import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedRequest, deniedPeerRequest, compareCount, compareRequest, compareResponse } from './participant-equivalence.mjs';

test('decision D permits only the proven disconnect result and removal of the management tool', () => {
  const name = 'origin-approved-disconnect-tool';
  const typed = {
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'command0', function: { name: 'manage_participants', arguments: '{"command":"disconnect"}' } }] },
      { role: 'tool', content: 'Ask the operator to review pending drafts before disconnecting.', tool_call_id: 'command0' },
      { role: 'user', content: 'check history' },
    ],
    tools: ['ls', 'read', 'manage_participants'].map(name => ({ function: { name } })),
  };
  const expected = approvedRequest(typed, name);
  assert.equal(typed.tools.length, 3);
  assert.equal(expected.messages[1].content, 'Side participants disconnected.');
  assert.deepEqual(expected.tools, typed.tools.slice(0, 2));
  assert.throws(() => approvedRequest(typed, 'origin-tool'));
  assert.throws(() => approvedRequest(typed, 'origin-approved-publication-tool'));
  assert.throws(() => approvedRequest(expected, name));
  const altered = structuredClone(expected);
  altered.messages[2].content = 'different history';
  assert.throws(() => compareRequest([{ request: expected }], 0, altered, name));
  assert.throws(() => compareRequest([{ request: typed }], 0, expected, 'strict'));
});

test('denied peer comparison changes only the restricted row and its indexes', () => {
  const reply = { author: 'P', text: 'Main reply 2' };
  const user = data => ({ role: 'user', content: [{ type: 'text', text: JSON.stringify(data) }] });
  const typed = { model: 'second', messages: [user('unchanged'), user({ actor: 'B',
    messages: [{ author: 'O', text: 'fact' }, reply], newOperatorIndexes: [0], newMainIndexes: [1] }), user('later')], tools: [] };
  const expected = deniedPeerRequest(typed, 'fact');
  assert.deepEqual(expected.messages, [user('unchanged'), user({ actor: 'B', messages: [reply],
    newOperatorIndexes: [], newMainIndexes: [0] }), user('later')]);
  assert.throws(() => deniedPeerRequest(typed, 'other'));
  for (const changed of [typed, { ...expected, tools: ['extra'] }, { ...expected, messages: expected.messages.slice(0, 2) }]) {
    assert.throws(() => compareRequest([{ request: expected }], 0, changed, 'peer'));
  }
});

const tape = ['question', 'history'].map((content, i) => ({
  request: { model: 'probe', messages: [{ role: 'user', content }], tools: [{ name: 'status' }] },
  payload: `reply ${i}`,
}));

test('replay rejects altered history, tool definitions, request order and length', () => {
  assert.equal(compareRequest(tape, 0, structuredClone(tape[0].request), 'Main'), 'reply 0');
  const changed = structuredClone(tape[1].request);
  changed.messages[0].content = 'A: history';
  assert.throws(() => compareRequest(tape, 1, changed, 'Main'), /Main: request 2/);
  assert.throws(() => compareRequest(tape, 1, { ...tape[1].request, tools: [] }, 'Main'), /Main: request 2/);
  assert.throws(() => compareRequest(tape, 0, tape[1].request, 'Main'), /Main: request 1/);
  assert.throws(() => compareRequest(tape, 2, tape[0].request, 'Main'), /extra request 3/);
  assert.throws(() => compareCount(tape, 1, 'Main'), /request count/);
  assert.throws(() => compareResponse(tape[0].payload, 'different', 'side 1'), /changed response/);
});
