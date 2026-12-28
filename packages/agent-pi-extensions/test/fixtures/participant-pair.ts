import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import register from '../../extensions/participants.js';
import registerRecent from '../../extensions/recent-slash-commands.js';
import type { RepeatDispatch } from '../../extensions/repeat-turns.js';

// Observe production submissions without intercepting or replacing them.
export default function pair(pi: ExtensionAPI) {
  const work = new Set<Promise<void>>();
  pi.events.on('narada:participant-work', data => {
    const task = data as Promise<void>;
    work.add(task);
    void task.finally(() => work.delete(task));
  });
  pi.registerCommand('pair-drain', { description: 'Wait for the local test session', async handler(id, ctx) {
    for (;;) {
      await ctx.waitForIdle();
      await Promise.all([...work]);
      await new Promise(resolve => setImmediate(resolve));
      if (ctx.isIdle() && !ctx.hasPendingMessages() && !work.size) break;
    }
    ctx.ui.notify(`PAIR drained ${id}`);
  } });
  pi.registerCommand('pair-branch', { description: 'Summarize the branch back to the original snapshot', async handler(_, ctx) {
    const base = ctx.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'assistant');
    if (!base) throw Error('Missing branch base');
    const result = await ctx.navigateTree(base.id, { summarize: true });
    if (!result.cancelled) ctx.ui.notify('PAIR branch complete');
  } });
  // Hold the first repeat settlement after the provider decision in both runs.
  // Pi drains submissions only when the settlement handler returns.
  let first: RepeatDispatch | undefined, held = false;
  const release = Promise.withResolvers<void>();
  pi.events.on('narada:repeat-dispatch', data => { first ??= data as RepeatDispatch; });
  pi.on('session_start', (_, ctx) => {
    ctx.ui.onTerminalInput(data => {
      if (held && data === '\x1b[24~') {
        release.resolve();
        return { consume: true };
      }
    });
  });
  pi.on('input', (event, ctx) => {
    if (event.text.trim() === 'Side  contribution 1') {
      appendFileSync(process.env.PARTICIPANT_PROBE_TRACE!, `${event.source}\n`);
    }
    if (event.streamingBehavior) setImmediate(() => ctx.ui.notify(`PAIR steering: ${event.text}`));
  });
  pi.on('session_before_compact', (event, ctx) => {
    ctx.ui.notify(`PAIR compacting ${event.reason}`);
  });
  pi.on('session_compact', (_, ctx) => {
    setImmediate(() => ctx.ui.notify('PAIR compacted'));
  });
  if (process.env.PI_PAIR_EDITOR === 'recent-first') registerRecent(pi);
  register(pi);
  if (process.env.PI_PAIR_EDITOR === 'recent-last') registerRecent(pi);
  pi.on('before_agent_start', (_, ctx) => {
    if (!first?.owns() || !first.settle) return;
    const settle = first.settle;
    first.settle = async aborted => {
      await settle(aborted);
      held = true;
      ctx.ui.notify('PAIR repeat decision complete');
      await release.promise;
      held = false;
    };
  });
}
