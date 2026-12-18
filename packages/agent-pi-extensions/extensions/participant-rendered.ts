import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// The package also compiles against Pi versions before registerToolRenderer.
type Component = { render(width: number): string[] };
type Context = { toolCallId: string; isPartial: boolean; lastComponent?: Component };
type Renderer = (...args: [...unknown[], Context]) => Component;
type Renderers = { renderCall?: Renderer; renderResult?: Renderer };
type ToolAPI = { registerToolRenderer?: (resolve: (name: string, next: () => Renderers | undefined) => Renderers | undefined) => void };
type Slot = 'call' | 'result';
export type MainText = { author: 'P' | 'T'; text: string; evidence?: string };

const evidenceTools = new Set(['bash', 'edit', 'write']);
const clipped = (text: string, size: number) => text.length <= size ? text :
  `${text.slice(0, size / 2)}\n[excerpt omitted]\n${text.slice(-size / 2)}`;

// Only the participant selected by the operator may receive this extra text.
// Keep it separate from the ordinary rendered preview and SQLite transcript.
export function executionEvidence(pi: ExtensionAPI) {
  const allowed = new Set(pi.getAllTools().filter(t => t.sourceInfo.source === 'builtin' && evidenceTools.has(t.name)).map(t => t.name));
  const pending = new Map<string, { name: string; subject: string }>();
  const results = new Map<string, string>();
  return {
    call(id: string, name: string, args: Record<string, unknown>) {
      if (!allowed.has(name)) return;
      const subject = name === 'bash' ? args.command : args.path;
      if (typeof subject === 'string') pending.set(id, { name, subject: clipped(plain(subject.split('\n')), 1200) });
    },
    result(id: string, name: string, failed: boolean, output: string[], details: unknown) {
      const call = pending.get(id);
      if (!call || call.name !== name) return;
      pending.delete(id);
      const data = details as { diff?: unknown; truncation?: unknown } | undefined;
      const diff = name === 'edit' && !failed && typeof data?.diff === 'string' ? `\nDiff:\n${data.diff}` : '';
      const text = plain((output.join('\n') + diff).split('\n'));
      const status = failed ? 'error' : 'completed';
      results.set(id, `[Pi ${name}: ${status}${data?.truncation ? '; Pi truncated output' : ''}] ${call.subject}\n${clipped(text, 4000) || '[no text output]'}`);
      // Keep the last four results, not an unbounded copy of a tool-heavy run.
      if (results.size > 4) results.delete(results.keys().next().value!);
    },
    results,
  };
}

function plain(lines: string[]) {
  // Skip terminal graphics and control strings, not just their opening sequences.
  return lines.filter(line => !/\x1b(?:_|P|\]1337;)|[\x90\x9f]/u.test(line))
    .map(line => stripVTControlCharacters(line).replace(/[\p{Cc}\p{Cf}]/gu, '').trimEnd()).join('\n').trim();
}

export function renderedExchange(prompt: string, evidence?: ReturnType<typeof executionEvidence>) {
  const order: ({ text: string } | { id: string })[] = [];
  const tools = new Map<string, Partial<Record<Slot, string>>>();
  const waiting = new Set<string>();
  let ready: (() => void) | undefined;
  return {
    prompt, token: Symbol(), evidence,
    assistant(text: string) { if (text.trim()) order.push({ text }); },
    tool(id: string) {
      if (tools.has(id)) return;
      tools.set(id, {});
      order.push({ id });
    },
    expect(id: string, slot: Slot) {
      if (tools.has(id)) waiting.add(`${slot}:${id}`);
    },
    capture(id: string, slot: Slot, lines: string[]) {
      const tool = tools.get(id);
      if (!tool) return;
      tool[slot] = plain(lines);
      waiting.delete(`${slot}:${id}`);
      if (!waiting.size) ready?.();
    },
    // Fast local completions can finish before the next TUI paint. Never block
    // indefinitely on a hidden component, or substitute its raw tool result.
    async waitForPaint(waitMs = 150) {
      if (!waiting.size) return;
      await new Promise<void>(resolve => {
        const timeout = setTimeout(resolve, waitMs);
        ready = () => { clearTimeout(timeout); resolve(); };
      });
      ready = undefined;
    },
    messages() {
      const messages: MainText[] = [];
      for (const entry of order) {
        if ('text' in entry) messages.push({ author: 'P', text: entry.text });
        else {
          const tool = tools.get(entry.id)!;
          const text = [tool.call, tool.result].filter(Boolean).join('\n');
          const extra = evidence?.results.get(entry.id);
          if (extra) messages.push({ author: 'T', text, evidence: extra });
          else if (text) messages.push({ author: 'T', text });
        }
      }
      return messages;
    },
  };
}

// Observe actual render calls. Never render a second time, inspect raw results,
// or substitute tool arguments when a custom renderer hides them.
export function observeTools(pi: ExtensionAPI, current: () => ReturnType<typeof renderedExchange> | undefined) {
  const api = pi as ToolAPI;
  if (!api.registerToolRenderer) return false;
  const originals = new WeakMap<Component, Component>();
  function wrap(renderer: Renderer, slot: Slot): Renderer {
    return (...args) => {
      const ctx = args[args.length - 1] as Context;
      const original = ctx.lastComponent && originals.get(ctx.lastComponent);
      if (original) args[args.length - 1] = { ...ctx, lastComponent: original };
      const component = renderer(...args);
      const token = current()?.token;
      if (!token || ctx.isPartial || !component) return component;
      const id = ctx.toolCallId;
      current()?.expect(id, slot);
      const proxy = new Proxy(component, {
        get(target, key) {
          if (key === 'render') return (width: number) => {
            const lines = target.render(width);
            const exchange = current();
            if (exchange?.token === token) exchange.capture(id, slot, lines);
            return lines;
          };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      originals.set(proxy, component);
      return proxy;
    };
  }
  api.registerToolRenderer((_name, next) => {
    const base = next();
    if (!base || !current()) return base;
    return { ...base,
      ...(base.renderCall && { renderCall: wrap(base.renderCall, 'call') }),
      ...(base.renderResult && { renderResult: wrap(base.renderResult, 'result') }),
    };
  });
  return true;
}
