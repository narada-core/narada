import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Check, Operation, Report } from './readiness-client.js';

import { blocksPrompt } from './readiness-client.js';

type Record = { label: string; blocks: boolean; since: number; stale?: boolean };
const setting = 'narada-readiness-minutes';

export default function register(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined, timer: NodeJS.Timeout | undefined;
  let minutes = 30, status = '';
  const operations = new Map<Operation, Record>();
  const ignored = new WeakSet<Operation>();
  const waits = new Map<string, { since: number; warned?: boolean }>();
  let compact: Record | undefined, submission: Record | undefined;

  function start(op: Operation) {
    if (!ctx || ignored.has(op) || operations.has(op)) return;
    operations.set(op, { label: [op.actor, op.kind].filter(Boolean).join(' '), since: Date.now(),
      blocks: blocksPrompt(op.kind) });
  }
  function records(): Record[] {
    if (!ctx) return [];
    const rows = [...operations.values()];
    if (compact) rows.push(compact);
    if (submission) rows.push(submission);
    if (!ctx.isIdle()) rows.push({ label: 'Main busy', blocks: true, since: Date.now() });
    if (ctx.hasPendingMessages()) rows.push({ label: 'Main input pending', blocks: true, since: Date.now() });
    return rows;
  }
  function display(rows = records()) {
    if (!ctx) return;
    const reasons = [...new Set(rows.filter(r => r.blocks).map(r => r.label))].join(', ');
    const text = waits.size ? `${[...waits.keys()].join(', ')} waiting: ${reasons || 'ready to submit'}` : '';
    if (text !== status) ctx.ui.setStatus('readiness', text || undefined);
    status = text;
    for (const [source, wait] of waits) {
      if (reasons && !wait.warned && Date.now() - wait.since >= minutes * 60000) {
        wait.warned = true;
        ctx.ui.notify(`${source} has waited ${minutes} min: ${reasons}. Waiting continues. Use /readiness.`, 'warning');
      }
    }
  }
  function stale(row: Record) {
    if (row.stale) return;
    row.stale = true;
    ctx?.ui.notify(`Cannot confirm ${row.label}. The record stays active. Check /readiness.`, 'warning');
  }
  function reconcile(periodic = false) {
    const reports = new Map<object, ReadonlySet<Operation>>();
    const report: Report = (owner, active) => reports.set(owner, active);
    pi.events.emit('narada:activity-query', report);
    for (const [owner, active] of reports) for (const op of active) if (op.owner === owner) start(op);
    for (const [op, row] of operations) {
      const active = reports.get(op.owner);
      if (active && !active.has(op)) operations.delete(op);
      else if (!active && periodic) stale(row);
      else if (active) row.stale = false;
    }
    // Pi gives no negative receipt for an intercepted prompt. Idle alone is
    // not proof that it will never start. Do not automatically send it again.
    if (periodic && ctx?.isIdle()) for (const row of [submission, compact]) {
      if (row && Date.now() - row.since >= 30000) stale(row);
    }
    display();
  }
  pi.events.on('narada:activity-start', data => { start(data as Operation); display(); });
  pi.events.on('narada:activity-end', data => { operations.delete(data as Operation); display(); });
  pi.events.on('narada:wait-end', data => { waits.delete(data as string); display(); });
  pi.events.on('narada:readiness', data => {
    const check = data as Check;
    const { source, reserve } = check;
    const reply = check.claim?.() ?? check.reply;
    if (!ctx) return reply(false);
    reconcile();
    if (records().some(r => r.blocks)) {
      if (!waits.has(source)) waits.set(source, { since: Date.now() });
      display();
      return reply(false);
    }
    waits.delete(source);
    // Reserve synchronously across the gap between sendUserMessage and Pi's
    // agent_start. Two sources can otherwise observe the same idle state.
    if (reserve) {
      const ticket = submission = { label: `${source} input pending`, blocks: true, since: Date.now() };
      reply(true, () => { if (submission === ticket) submission = undefined; display(); });
    } else reply(true);
    display();
  });
  pi.on('agent_start', () => { submission = undefined; display(); });
  pi.on('session_before_compact', () => { compact = { label: 'Main compaction', since: Date.now(), blocks: true }; display(); });
  const done = () => { compact = undefined; display(); };
  pi.on('session_compact', done);
  pi.on('session_compact_failed', done);
  function stop() {
    clearInterval(timer);
    waits.clear(); operations.clear(); compact = submission = undefined;
    display(); ctx = undefined;
  }
  function init(current: ExtensionContext) {
    stop(); ctx = current; minutes = 30;
    for (const entry of current.sessionManager.getBranch()) if (entry.type === 'custom' && entry.customType === setting &&
      typeof entry.data === 'number' && Number.isSafeInteger(entry.data) && entry.data > 0) minutes = entry.data;
    timer = setInterval(() => reconcile(true), 1000);
    timer.unref();
  }
  pi.on('session_start', (_, current) => init(current));
  pi.on('session_tree', (_, current) => init(current));
  pi.on('session_shutdown', stop);
  pi.registerCommand('readiness', {
    description: 'Inspect operations, recover a stale record or set the warning interval (warn MINUTES)',
    async handler(args, current) {
      const ui = current.ui;
      if (args.trim()) {
        const value = Number(/^warn ([1-9]\d*)$/.exec(args.trim())?.[1]);
        if (!Number.isSafeInteger(value)) return ui.notify('Use /readiness or /readiness warn MINUTES.', 'warning');
        pi.appendEntry(setting, value); minutes = value;
        return ui.notify(`Readiness warning after ${minutes} min.`, 'info');
      }
      const rows = records();
      ui.notify([`Warning after ${minutes} min.`, ...rows.map(r => `${r.blocks ? 'Blocks' : 'Does not block'}: ${r.label}${r.stale ? ' (stale)' : ''}`),
        ...(rows.length ? [] : ['No active operations.']), ...Array.from(waits.keys(), name => `Waiting: ${name}`)].join('\n'), 'info');
      const staleRows = rows.filter(r => r.stale);
      if (!staleRows.length || !current.hasUI) return;
      const labels = staleRows.map((r, i) => `${i + 1}. ${r.label}`);
      const choice = await ui.select('Recover a stale record', ['Keep all records', ...labels]);
      const row = staleRows[labels.indexOf(choice ?? '')];
      if (!row || !await ui.confirm(`Remove ${row.label}?`, 'This does not stop the operation. Another prompt can start.')) return;
      if (!row.stale || !records().includes(row)) return;
      for (const [op, record] of operations) if (record === row) { ignored.add(op); operations.delete(op); }
      if (row === compact) compact = undefined;
      if (row === submission) submission = undefined;
      display();
    },
  });
}
