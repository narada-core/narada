// Run against the isolated runtime, not the development SDK.
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import test from 'node:test';

const base = pathToFileURL(process.argv[2]);
const { visibleWidth } = await import(pathToFileURL(createRequire(base).resolve('@earendil-works/pi-tui')));
const { initTheme } = await import(new URL('./modes/interactive/theme/theme.js', base));
const { UserMessageComponent } = await import(new URL('./modes/interactive/components/user-message.js', base));
initTheme('dark');
const body = '**Review**\n\n```text\n  indent\n```';
const component = display => new UserMessageComponent(body, undefined, 1, [], undefined, undefined, display);

test('participant frames preserve Markdown, indentation and terminal width across resizes', () => {
  const view = component({ actor: 'B', nickname: '月光' });
  for (const width of [80, 32, 11, 7, 5, 80]) {
    const lines = view.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width), `Overflow at ${width}`);
    const plain = lines.map(stripVTControlCharacters);
    assert.match(plain[0], /\[B\]/);
    if (width >= 7) {
      assert.ok(plain.slice(1, -1).every(line => line.startsWith('│')));
      assert.match(plain.at(-1), /^╰─+/);
    }
    if (width >= 32) {
      assert.match(plain[0], /月光/);
      assert.equal(plain.filter(line => line.includes('Review')).length, 1);
      assert.ok(plain.some(line => line.includes('  indent')));
    }
  }
  assert.doesNotMatch(component().render(80).join('\n'), /╭─|Published by/);
});

test('each slot has its own border color, independent of the nickname', () => {
  if (process.env.NO_COLOR !== undefined) return;
  const border = actor => component({ actor }).render(60)[1];
  assert.equal(new Set([...'ABCDEFGHIJ'].map(border)).size, 10);
  assert.equal(border('B'), component({ actor: 'B', nickname: 'Nova' }).render(60)[1]);
});
