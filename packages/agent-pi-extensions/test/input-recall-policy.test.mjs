import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRecall } from '../extensions/input-recall-policy.ts';

const editor = text => classifyRecall({ source: 'editor', text });

test('recall policy preserves exact reusable input and leaves unowned commands to Pi', () => {
  const text = '/repeat 3  first line\n  second line  ';
  assert.deepEqual(editor(text), { kind: 'command', text });
  assert.deepEqual(editor('/repeat-cycle 2 4'), { kind: 'command', text: '/repeat-cycle 2 4' });
  assert.deepEqual(editor('  plain prompt\n'), { kind: 'prompt', text: '  plain prompt\n' });
  for (const command of ['/snippet', '/snippet insert "A title"', '/snippet delete name', '/prompt-history', '/on-context-threshold check', '/repeat 201 too many', '/repeat-cycle 0 4', '/repeat-cycle']) {
    assert.deepEqual(editor(command), { kind: 'omit' }, command);
  }
  for (const command of ['/settings', '/third-party argument', '!shell']) {
    assert.deepEqual(editor(command), { kind: 'native' }, command);
  }
});

test('recall distinguishes input source even when the text is identical', () => {
  const text = 'same prompt';
  assert.deepEqual(classifyRecall({ source: 'automatic', text }), { kind: 'omit' });
  assert.deepEqual(classifyRecall({ source: 'queue', text, startConfirmed: false }), { kind: 'omit' });
  assert.deepEqual(classifyRecall({ source: 'queue', text, startConfirmed: true }), { kind: 'prompt', text });
  assert.deepEqual(editor(text), { kind: 'prompt', text });
});
