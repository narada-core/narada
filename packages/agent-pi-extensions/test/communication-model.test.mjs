import assert from 'node:assert/strict';
import test from 'node:test';
import { participant } from '../communication/model.ts';
import { createScheduler } from '../communication/scheduler.ts';
import { openWorkspace } from '../communication/sqlite.ts';

function setup(t, complete) {
  const host = openWorkspace(':memory:', 'O');
  t.after(() => host.close());
  for (const id of ['O', 'A', 'B']) host.workspace.register(id, id);
  const operator = host.workspace.bind('O');
  const main = operator.create('main', 'Main', ['O', 'A', 'B']);
  const scheduler = createScheduler(host, new Map([['A', participant(complete)]]));
  return { host, main, operator, scheduler };
}

test('provider receives only permitted publications, and can create a solo child without triggering itself', async t => {
  const requests = [];
  const { host, main, operator, scheduler } = setup(t, async (_system, content, signal) => {
    assert.equal(signal.aborted, false);
    requests.push(JSON.parse(content));
    return JSON.stringify([{ create: 'My notes', members: ['A'] }, { send: 'solo content', to: 'new' }, { send: 'answer' }]);
  });
  const other = operator.create('other', 'Restricted title', ['O', 'B'], main);
  operator.send('secret', other, 'restricted content');
  await scheduler.resume();
  const publication = await scheduler.send('question', main, 'hello');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages, [{ author: 'O', text: 'hello', publication }]);
  assert.deepEqual(requests[0].rooms.map(r => r.id), [main]);
  assert.deepEqual(host.runs.history()[0].inputs, [publication]);
  const a = host.workspace.bind('A');
  const notes = a.list().find(r => r.title === 'My notes');
  assert.equal(notes.parent, main);
  assert.equal(a.open(notes.id)[0].text, 'solo content');
  assert.throws(() => operator.open(notes.id), /unavailable/);
  assert.deepEqual(operator.open(main).map(m => m.text), ['hello', 'answer']);
});

test('invalid replies cannot impersonate the operator, invoke arbitrary tools, or write to an inaccessible room', async t => {
  let reply;
  const { host, main, operator, scheduler } = setup(t, async () => reply);
  const other = operator.create('other', 'Private', ['O'], main);
  await scheduler.resume();
  for (const actions of [
    [{ send: 'spoof', author: 'O' }], [{ send: 'premature' }, { tool: 'shell' }],
    [{ send: 'private', to: other }], Array(8).fill({ send: 'extra' }), [],
  ]) {
    reply = JSON.stringify(actions);
    await scheduler.send(reply, main, 'test');
  }
  assert.deepEqual(host.runs.history().map(r => r.status), ['failed', 'failed', 'failed', 'failed', 'silent']);
  assert.ok(operator.open(main).every(row => row.author === 'O'));
  assert.deepEqual(operator.open(other), []);
});
