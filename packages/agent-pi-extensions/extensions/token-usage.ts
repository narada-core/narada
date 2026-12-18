import type { Theme } from '@earendil-works/pi-coding-agent';

export type Counts = { input: number; output: number; cacheRead: number; cacheWrite: number };
export const emptyCounts = (): Counts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export function validCounts(value: unknown): value is Counts {
  if (!value || typeof value !== 'object') return false;
  const { input, output, cacheRead, cacheWrite } = value as Counts;
  return [input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0);
}
export function addCounts(sum: Counts, usage: Counts) {
  sum.input += usage.input;
  sum.output += usage.output;
  sum.cacheRead += usage.cacheRead;
  sum.cacheWrite += usage.cacheWrite;
}
export const totalTokens = (u: Counts) => u.input + u.cacheWrite + u.cacheRead + u.output;
// Pi initializes usage to zero even when a provider sends no statistics.
export function measured(value: unknown): value is Counts {
  return validCounts(value) && totalTokens(value) > 0;
}

export function turnDisplay(lines: string[], theme: Theme) {
  return { invalidate() {}, render(width: number) {
    const out: string[] = [];
    if (width < 1) return out;
    const pad = width >= 3 ? ' ' : '';
    const columns = width - 2 * pad.length;
    for (const line of lines) {
      for (let i = 0; i < line.length; i += columns) out.push(pad + theme.fg('dim', line.slice(i, i + columns)));
    }
    return out;
  } };
}

export const number = new Intl.NumberFormat('en-US').format;
export function tokenText(u: Counts) {
  return `Tokens: ${number(u.input + u.cacheWrite)} uncached in / ${number(u.cacheRead)} cached in / ${number(u.output)} out`;
}
