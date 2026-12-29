import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI, ExtensionContext, ToolRenderers } from '@earendil-works/pi-coding-agent';

const builtins = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell']);
const views = ['hide', 'compact', 'single-line', 'model-visible', 'full-output'] as const;
const status = 'narada-mcp-tool-view';
type Component = ReturnType<NonNullable<ToolRenderers['renderCall']>>;
type RenderContext = Parameters<NonNullable<ToolRenderers['renderCall']>>[2];
type Theme = ExtensionContext['ui']['theme'];
type Box = Component & { addChild(component: Component): void };

export default function toolView(pi: ExtensionAPI) {
  let index = 0;
  let enabled = true;
  let unsubscribe: (() => void) | undefined;
  let Box: (new (paddingX: number, paddingY: number, background: (text: string) => string) => Box) | undefined;
  const originals = new WeakMap<Component, Component>();
  const unwrap = (ctx: RenderContext) => ctx.lastComponent
    ? { ...ctx, lastComponent: originals.get(ctx.lastComponent) ?? ctx.lastComponent } : ctx;

  // Pi keeps old components when the expansion flag does not change. Read
  // the current view on each paint, without rebuilding the whole transcript.
  function wrap(component: Component, ctx: RenderContext, theme: Theme, call: boolean): Component {
    let box: Box | undefined;
    const wrapper = {
      render(width: number) {
        if (!enabled) return component.render(width);
        const view = views[index];
        if (view === 'hide' || (view === 'single-line' && !call)) return [];
        if (view === 'single-line') return component.render(width).slice(0, 1);
        if (!Box) return component.render(width);
        if (!box) {
          const color = ctx.isError ? 'toolErrorBg' : ctx.isPartial ? 'toolPendingBg' : 'toolSuccessBg';
          box = new Box(ctx.outputPad ?? 1, 0, text => theme.bg(color, text));
          box.addChild(component);
        }
        return box.render(width);
      },
      invalidate() { if (box) box.invalidate(); else component.invalidate(); },
    };
    originals.set(wrapper, component);
    return wrapper;
  }

  // Install before session_start so Pi also applies the view to restored calls.
  pi.registerToolRenderer((name, next) => {
    const base = next();
    if (!enabled || !builtins.has(name) || !base?.renderCall || !base.renderResult ||
        !pi.getAllTools().some(t => t.name === name && t.sourceInfo.source === 'builtin')) return base;
    const { renderCall, renderResult } = base;
    return {
      ...base, renderShell: 'self',
      renderCall: (args, theme, ctx) => wrap(renderCall(args, theme, unwrap(ctx)), ctx, theme, true),
      renderResult: (result, options, theme, ctx) => wrap(renderResult(result, options, theme, unwrap(ctx)), ctx, theme, false),
    };
  });

  function sync(ui: ExtensionContext['ui']) {
    const view = views[index];
    const expanded = view === 'full-output';
    if (ui.getToolsExpanded() !== expanded) ui.setToolsExpanded(expanded);
    const shells = expanded ? 'expanded' : view === 'hide' ? 'hidden' : 'collapsed';
    const next = views[(index + 1) % views.length];
    ui.setStatus(status, ui.theme.fg('muted', `Tool view: ${view} · shells ${shells} · F8: ${next}`));
  }

  pi.on('session_start', async (_, ctx) => {
    unsubscribe?.();
    unsubscribe = undefined;
    index = 0;
    // The standalone MCP extension already owns these keys and the footer.
    // Bind only when it is absent, after Pi has populated the command registry.
    enabled = ctx.hasUI && ctx.mode === 'tui' && !pi.getCommands().some(c => c.name === 'narada-identity');
    if (!enabled) return;
    const require = createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const tui = await import(pathToFileURL(require.resolve('@earendil-works/pi-tui')).href);
    Box = tui.Box;
    unsubscribe = ctx.ui.onTerminalInput(data => {
      if (!tui.matchesKey(data, 'f8') && !tui.matchesKey(data, 'ctrl+shift+m')) return;
      index = (index + 1) % views.length;
      sync(ctx.ui);
      return { consume: true };
    });
    sync(ctx.ui);
  });
  pi.on('session_shutdown', (_, ctx) => {
    unsubscribe?.();
    unsubscribe = undefined;
    if (enabled && ctx.hasUI) ctx.ui.setStatus(status, undefined);
    index = 0;
  });
}
