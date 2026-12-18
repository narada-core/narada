import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspace } from '../communication/domain.ts';

function setup() {
  const workspace = createWorkspace('O');
  const ids = ['O', 'A', 'B', 'C'];
  const [o, a, b, c] = ids.map(id => {
    workspace.register(`register-${id}`, id);
    return workspace.bind(id);
  });
  const main = o.create('start', 'Main', ['O', 'A', 'B']);
  return { workspace, ids, o, a, b, c, main };
}

const texts = rows => rows.map(row => row.text);

test('three participants contribute independently; only a new conclusion crosses rooms', () => {
  const { o, a, b, c, main } = setup();
  o.send('1', main, 'question');
  a.send('1', main, 'proposal');
  b.send('1', main, 'alternative');
  const pair = a.create('2', 'Technical', ['A', 'B'], main);
  assert.deepEqual(b.open(pair), []);
  a.send('3', pair, 'detail');
  b.send('2', pair, 'trade-off');
  b.send('3', main, 'conclusion');
  assert.deepEqual(texts(a.open(pair)), ['detail', 'trade-off']);
  for (const member of [o, a, b]) {
    assert.deepEqual(texts(member.open(main)), ['question', 'proposal', 'alternative', 'conclusion']);
    assert.deepEqual(member.open(main).map(m => m.author), ['O', 'A', 'B', 'B']);
  }
  assert.deepEqual(o.list().map(r => r.title), ['Main']);
  assert.deepEqual(c.list(), []);
  assert.throws(() => o.open(pair), /unavailable/);
});

test('nested links hide inaccessible parents; solo notes and four-member rooms use the same rules', () => {
  const { o, a, b, c, ids, main } = setup();
  const privateRoom = o.create('1', 'Private', ['O', 'B'], main);
  o.send('2', privateRoom, 'private');
  const nested = b.create('1', 'Nested', ['B', 'C'], privateRoom);
  assert.equal(b.list().find(r => r.id === nested).parent, privateRoom);
  assert.deepEqual(c.list(), [{ id: nested, title: 'Nested', access: 'member', members: ['B', 'C'] }]);
  assert.throws(() => c.create('1', 'Leak', ['C'], privateRoom), /unavailable/);
  for (const owner of [o, b]) {
    const id = owner === o ? 'O' : 'B';
    const solo = owner.create('notes', 'Notes', [id], privateRoom);
    owner.send('note', solo, 'solo');
    assert.deepEqual(texts(owner.open(solo)), ['solo']);
    assert.throws(() => (owner === o ? b : o).open(solo), /unavailable/);
    assert.throws(() => owner.leave('exit', solo), /last member/);
  }
  assert.deepEqual(a.list().map(r => r.title), ['Main']);
  const all = a.create('all', 'All', ids, main);
  c.send('hello', all, 'fourth');
  for (const member of [o, a, b, c]) assert.deepEqual(texts(member.open(all)), ['fourth']);
});

test('observation is explicit, read-only, revocable and does not propagate', () => {
  const { workspace, o, a, main } = setup();
  const pair = a.create('1', 'Pair', ['A', 'B'], main);
  a.send('2', pair, 'before grant');
  const child = a.create('3', 'Child', ['A'], pair);
  assert.deepEqual(workspace.observed(), []);
  assert.throws(() => workspace.inspect(pair), /unavailable/);
  workspace.setObservation('grant', pair, true);
  const before = workspace.history();
  assert.equal(workspace.inspect(pair)[0].access, 'observer');
  assert.deepEqual(texts(workspace.inspect(pair)), ['before grant']);
  assert.deepEqual(workspace.observed().map(r => r.id), [pair]);
  assert.throws(() => workspace.inspect(child), /unavailable/);
  assert.throws(() => o.open(pair), /unavailable/);
  assert.throws(() => o.send('write', pair, 'not allowed'), /unavailable/);
  assert.throws(() => o.invite('join', pair, 'O'), /unavailable/);
  assert.deepEqual(workspace.history(), before);
  workspace.setObservation('revoke', pair, false);
  assert.throws(() => workspace.inspect(pair), /unavailable/);
  assert.deepEqual(workspace.observed(), []);
});

test('combined display follows publication order and never adds observed text to Main', () => {
  const { workspace, o, a, main } = setup();
  const pair = a.create('pair', 'Pair', ['A', 'B'], main);
  o.send('1', main, 'question');
  a.send('1', pair, 'detail');
  a.send('2', main, 'answer');
  workspace.setObservation('allow', pair, true);
  assert.throws(() => workspace.combined([pair]), /unavailable/);
  const rows = workspace.combined([main, main], [pair]);
  assert.deepEqual(texts(rows), ['question', 'detail', 'answer']);
  assert.deepEqual(rows.map(row => row.access), ['member', 'observer', 'member']);
  assert.deepEqual(texts(o.open(main)), ['question', 'answer']);
  workspace.setObservation('stop', pair, false);
  assert.throws(() => workspace.combined([main], [pair]), /unavailable/);
});

test('invite and rejoin start new delivery windows; stale handles cannot send', () => {
  const { o, c, main } = setup();
  o.send('1', main, 'old');
  o.invite('2', main, 'C');
  o.send('3', main, 'current');
  assert.deepEqual(texts(c.open(main)), ['current']);
  c.leave('leave', main);
  assert.throws(() => c.open(main), /unavailable/);
  assert.throws(() => c.send('denied', main, 'forbidden'), /unavailable/);
  o.send('4', main, 'absent');
  o.invite('5', main, 'C');
  assert.deepEqual(c.open(main), []);
  c.send('6', main, 'new');
  assert.deepEqual(texts(c.open(main)), ['new']);
});

test('retries are actor-scoped; republication preserves authorship and creates fresh deliveries', () => {
  const { workspace, o, a, b, main } = setup();
  const pair = a.create('pair', 'Pair', ['A', 'B'], main);
  const first = a.send('send', pair, 'idea');
  assert.equal(a.send('send', pair, 'idea'), first);
  assert.throws(() => a.send('send', main, 'idea'), /reused/);
  assert.throws(() => a.send('send', pair, 'changed'), /reused/);
  const [{ message }] = b.open(pair);
  assert.throws(() => b.republish('copy', main, message), /author/);
  const second = a.republish('copy', main, message);
  assert.notEqual(first, second);
  assert.equal(o.open(main)[0].message, message);
  const events = workspace.history().flatMap(batch => batch.events);
  assert.equal(events.filter(e => e.type === 'message.authored').length, 1);
  assert.equal(events.filter(e => e.type === 'message.published').length, 2);
  assert.equal(events.filter(e => e.type === 'message.delivered').length, 5);
});

test('rejected operations are atomic and projections cannot mutate the log', () => {
  const { workspace, o, a, main } = setup();
  const before = workspace.history();
  assert.throws(() => workspace.bind('unknown'), /Unknown/);
  assert.throws(() => o.create('bad', 'Empty', []), /Creator/);
  assert.throws(() => o.create('bad', 'Invalid', ['O', 'unknown']), /Unknown/);
  assert.throws(() => a.send('bad', main, '  '), /nonempty/);
  o.list()[0].members.push('unknown');
  workspace.history()[0].events.length = 0;
  assert.deepEqual(workspace.history(), before);
  assert.deepEqual(o.list()[0].members, ['O', 'A', 'B']);
});
