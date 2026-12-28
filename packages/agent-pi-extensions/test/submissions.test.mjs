import assert from 'node:assert/strict';
import test from 'node:test';
import { submissionQueue } from '../communication/submissions.ts';

test('identical submissions use port ownership, not text, id strings or callback order', async () => {
  const q = submissionQueue(), a = q.extension(), b = q.extension();
  const [first, second, typed] = await Promise.all([a, b, q.editor].map(async port => port.submit('same', 'steer')));
  assert.equal(new Set([first.id, second.id, typed.id]).size, 3);
  assert.equal(a.status({ ...first }), undefined);
  assert.equal(a.status(second), undefined);
  assert.equal(b.withdraw(first), false);
  assert.equal(q.editor.withdraw(second), false);
  const batch = q.take(3);
  assert.deepEqual(batch.items.map(item => item.receipt), [first, second, typed]);
  assert.deepEqual(batch.items.map(item => item.literal), [true, true, false]);
  assert.equal(a.status(first), 'inFlight');
  assert.equal(a.withdraw(first), false);
  assert.ok(batch.finish('consumed'));
  assert.equal(a.status(first), 'consumed');
  assert.equal(b.status(second), 'consumed');
  assert.equal(q.editor.status(typed), 'consumed');
  assert.equal(q.size, 0);
});

for (const reverse of [false, true]) {
  test(`FIFO and overflow retry, follow-up ${reverse ? 'first' : 'last'}`, () => {
    const q = submissionQueue(), port = q.extension();
    const submissions = [() => port.submit('/quit', 'steer'), () => q.editor.submit('next', 'followUp')];
    const [one, two] = (reverse ? submissions.reverse() : submissions).map(submit => submit());
    const batch = q.take(10);
    assert.deepEqual(batch.items.map(item => item.receipt), [one]);
    assert.equal(q.take(), undefined);
    const three = port.submit('!echo test', 'steer');
    assert.ok(batch.finish('retry'));
    assert.equal(batch.finish('rejected'), false);
    for (const expected of [one, two, three]) {
      const next = q.take();
      const [item] = next.items;
      assert.equal(item.receipt, expected);
      assert.equal(item.mode, item.text === 'next' ? 'followUp' : 'steer');
      assert.equal(item.literal, item.text !== 'next');
      assert.ok(next.finish('consumed'));
    }
    assert.equal(q.take(), undefined);
  });
}

test('withdraw before restoring only editor input; resubmission uses a fresh receipt', () => {
  const q = submissionQueue(), port = q.extension();
  const a = port.submit('same', 'steer'), b = q.editor.submit('same', 'followUp');
  const c = port.submit('/disconnect', 'steer');
  assert.ok(port.withdraw(a));
  assert.equal(port.withdraw(a), false);
  assert.deepEqual(q.dequeue(), ['same']);
  assert.equal(port.status(a), 'withdrawn');
  assert.equal(q.editor.status(b), 'withdrawn');
  assert.equal(port.status(c), 'withdrawn');
  const fresh = q.editor.submit('same', 'followUp');
  assert.notEqual(fresh.id, b.id);
  q.take().finish('rejected');
  assert.equal(q.editor.status(fresh), 'rejected');
});

test('navigation invalidates pending and in-flight submissions, including stale retries', () => {
  const q = submissionQueue(), old = q.extension();
  const a = old.submit('same', 'steer'), b = old.submit('same', 'steer');
  const batch = q.take();
  q.close();
  assert.equal(old.status(a), 'replaced');
  assert.equal(old.status(b), 'replaced');
  assert.equal(batch.finish('retry'), false);
  assert.throws(() => old.submit('same', 'steer'), /ended/);
  assert.equal(q.size, 0);
  const next = submissionQueue();
  assert.equal(next.extension().status(a), undefined);
  assert.equal(next.take(), undefined);
});
