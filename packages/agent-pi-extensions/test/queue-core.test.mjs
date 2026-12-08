import assert from 'node:assert/strict';
import test from 'node:test';
import { DispatchOwner, WorkQueue } from '../extensions/queue-core.ts';

const classify = text => {
  if (!text.trim()) throw new Error('Empty item');
  return text.startsWith('/repeat ') ? 'repeat' : 'prompt';
};

const withDispatch = (dispatch, owner = new DispatchOwner()) => new WorkQueue(classify, { dispatch, owner });

test('queue holds without dispatch support and retains exact edited text', async () => {
  const queue = new WorkQueue(classify);
  const original = queue.add('/repeat old');
  assert.throws(() => queue.edit(original, ''));
  assert.equal(queue.edit(original, '/repeat final  text'), true);
  assert.equal(queue.remove(original), false);
  assert.equal(queue.canDispatch, false);
  assert.equal(await queue.runNext(), undefined);
  assert.equal(queue.items[0].text, '/repeat final  text');
});

test('queue waits for edit and whole repeat before allowing the next item', async () => {
  const seen = [];
  let finish;
  const queue = withDispatch(async (item, attempt) => {
    assert.equal(attempt.confirmStart(), true);
    seen.push(item.text);
    if (item.kind === 'repeat') await new Promise(resolve => { finish = resolve; });
    return { status: 'finished' };
  });
  queue.add('first');
  queue.add('/repeat 2 work');
  queue.add('last');
  const close = queue.beginEdit();
  assert.equal(await queue.runNext(), undefined);
  close();
  await queue.runNext();
  const repeat = queue.runNext();
  assert.equal(await queue.runNext(), undefined);
  assert.deepEqual(seen, ['first', '/repeat 2 work']);
  finish();
  await repeat;
  await queue.runNext();
  assert.deepEqual(seen, ['first', '/repeat 2 work', 'last']);
});

test('known abort pauses; uncertain dispatch cannot be retried or skipped', async () => {
  let attempts = 0;
  const queue = withDispatch(async (_item, attempt) => {
    if (++attempts === 1) {
      attempt.confirmStart();
      return { status: 'aborted', reason: 'Stopped' };
    }
    throw new Error('No confirmation');
  });
  queue.add('first');
  queue.add('last');
  assert.equal((await queue.runNext()).status, 'aborted');
  assert.equal(await queue.runNext(), undefined);
  assert.equal(queue.resolveBlocked('retry'), true);
  assert.equal((await queue.runNext()).status, 'unconfirmed');
  assert.equal(queue.resolveBlocked('retry'), false);
  assert.equal(queue.resolveBlocked('skip'), false);
  assert.equal(await queue.runNext(), undefined);
  assert.equal(queue.items.length, 2);
  assert.equal(queue.reconcile(Symbol(), { status: 'finished' }), false);
  assert.equal(queue.reconcile(queue.blocked.attemptId, { status: 'finished' }), true);
  assert.equal(queue.canDispatch, true);
  assert.equal(queue.items[0].text, 'last');
});

test('start confirmation controls readiness, and disposal does not stop a confirmed run', async () => {
  let finish, confirm;
  let stops = 0;
  const queue = withDispatch((_item, attempt) => {
    confirm = attempt.confirmStart;
    return new Promise(resolve => { finish = resolve; });
  });
  assert.equal(queue.hasDispatchAdapter, true);
  assert.equal(queue.canDispatch, false);
  queue.add('first');
  assert.equal(queue.canDispatch, true);
  const running = queue.runNext();
  assert.equal(queue.phase, 'starting');
  assert.equal(await queue.stopActive(), 'unavailable');
  assert.equal(confirm(() => { stops++; return true; }), true);
  assert.equal(queue.phase, 'running');
  assert.equal(queue.canDispatch, false);
  queue.dispose();
  assert.equal(stops, 0);
  assert.equal(confirm(), false);
  finish({ status: 'finished' });
  assert.equal(await running, undefined);
  assert.deepEqual(queue.items, []);
});

test('explicit stop is scoped to the confirmed run and does not permit false rejection', async () => {
  let finish;
  let stops = 0;
  const queue = withDispatch((_item, attempt) => {
    attempt.confirmStart(() => { if (++stops === 1) throw new Error('Stop transport failed'); return true; });
    return new Promise(resolve => { finish = resolve; });
  });
  queue.add('first');
  const running = queue.runNext();
  assert.equal(await queue.stopActive(), 'unconfirmed');
  assert.equal(await queue.stopActive(), 'accepted');
  assert.equal(await queue.stopActive(), 'unavailable');
  assert.equal(stops, 2);
  finish({ status: 'unconfirmed', reason: 'Lost result' });
  await running;
  const id = queue.blocked.attemptId;
  assert.equal(queue.reconcile(id, { status: 'rejected', reason: 'Did not start' }), false);
  assert.equal(queue.reconcile(id, { status: 'aborted', reason: 'Confirmed stop' }), true);
  assert.equal(queue.canDispatch, false);
  assert.equal(queue.resolveBlocked('skip'), true);
  assert.deepEqual(queue.items, []);
});

test('an adapter cannot finish an item without confirming its start', async () => {
  const queue = withDispatch(async () => ({ status: 'finished' }));
  queue.add('first');
  assert.equal((await queue.runNext()).status, 'unconfirmed');
  assert.equal(queue.items.length, 1);
  assert.equal(queue.canDispatch, false);
});

test('a replacement queue waits for a disposed queue to resolve its handed-off attempt', async () => {
  const owner = new DispatchOwner();
  let settle, id;
  const old = withDispatch((_item, attempt) => {
    id = attempt.id;
    return new Promise(resolve => { settle = resolve; });
  }, owner);
  old.add('old');
  const running = old.runNext();
  old.dispose();
  const replacement = withDispatch(async (_item, attempt) => {
    attempt.confirmStart();
    return { status: 'finished' };
  }, owner);
  replacement.add('new');
  assert.equal(replacement.canDispatch, false);
  settle({ status: 'unconfirmed', reason: 'Lost acknowledgment' });
  await running;
  assert.equal(await replacement.runNext(), undefined);
  assert.equal(old.reconcile(id, { status: 'rejected', reason: 'Host confirmed no start' }), true);
  assert.equal((await replacement.runNext()).status, 'finished');
});

test('early evidence is not lost when the adapter later reports uncertainty', async () => {
  let settle, id;
  const queue = withDispatch((_item, attempt) => {
    id = attempt.id;
    return new Promise(resolve => { settle = resolve; });
  });
  queue.add('first');
  queue.add('second');
  const running = queue.runNext();
  assert.equal(queue.reconcile(id, { status: 'finished' }), true);
  assert.equal((await running).status, 'finished');
  settle({ status: 'unconfirmed', reason: 'Adapter lost result' });
  assert.equal(queue.canDispatch, true);
  assert.equal(queue.items[0].text, 'second');
});
