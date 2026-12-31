import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import register from '../extensions/scheduler.ts';
import readiness from '../extensions/readiness.ts';
import { activities } from '../extensions/readiness-client.ts';
import { advance, localTime, nextTime, stamp } from '../extensions/prompt-schedule.ts';

const start = localTime('2026-01-01 09:00');
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start });
  return function open() {
    const hooks = {}, events = new EventEmitter(), sent = [], notices = [], status = [], screens = [];
    let choices = [], session = 'main', command, tool;
    const ctx = { hasUI: true, mode: 'tui', sessionManager: { getSessionId: () => session },
      isIdle: () => true, hasPendingMessages: () => false,
      ui: { notify: text => notices.push(text), setStatus: (_, text) => status.push(text), getEditorText: () => '',
        select(title, options) {
          screens.push([title, ...options].join('\n'));
          const item = choices.shift();
          if (!item) return;
          const match = options.find(x => x.startsWith(item));
          assert.ok(match, `${item} missing in ${options.join('; ')}`);
          return match;
        }, input: () => choices.shift(), editor: () => choices.shift(), confirm: () => choices.shift() === true },
    };
    const pi = { events, on: (name, fn) => { hooks[name] = fn; }, sendUserMessage: text => { sent.push(text); hooks.before_agent_start({ prompt: text }, ctx); },
      registerTool(spec) { assert.equal(spec.name, 'manage_schedules'); tool = spec; },
      registerCommand(name, spec) { assert.equal(name, 'scheduler'); command = spec.handler; } };
    register(pi, dir);
    const fire = name => hooks[name]({}, ctx);
    const restart = (id = session) => { fire('session_shutdown'); session = id; fire('session_start'); };
    fire('session_start');
    t.after(() => fire('session_shutdown'));
    const menu = async (...steps) => { choices = steps; await command('', ctx); assert.deepEqual(choices, []); };
    function history() {
      const db = new DatabaseSync(join(dir, readdirSync(dir).find(name => name.endsWith('.sqlite'))), { readOnly: true });
      try { return JSON.parse(db.prepare('SELECT data FROM schedules WHERE id=1').get().data).history; }
      finally { db.close(); }
    }
    const call = async (action, args = {}) => JSON.parse((await tool.execute('test', { action, ...args }, undefined, undefined, ctx)).content[0].text);
    const grant = (...names) => menu('Main model permissions', ...names.flatMap(name => [name, true]), 'Back');
    return { menu, restart, fire, ctx, pi, events, sent, notices, status, screens, history, call, grant,
      add: (name = 'Check') => menu('Add', name, `Do ${name}`, 'Every N minutes', '1', 'Set number', '2', true),
      tick: seconds => t.mock.timers.tick(seconds * 1000) };
  };
}

const recurring = { name: 'Check', prompt: 'Review', minutes: 1, runs: 'unlimited' };

test('Main creates unlimited paused schedules without view or activation authority', async t => {
  const h = setup(t)();
  assert.deepEqual((await h.call('permissions')).allowed, []);
  for (const action of ['list', 'inspect', 'create', 'enable', 'disable', 'edit', 'delete']) await assert.rejects(h.call(action), /permission is off/);
  await h.grant('Create');
  const { id, status } = await h.call('create', recurring);
  assert.equal(status, 'paused');
  h.tick(120);
  assert.deepEqual(h.sent, []);
  await assert.rejects(h.call('enable', { id }), /permission is off/);
  await h.grant('Enable');
  h.restart();
  await h.call('enable', { id });
  await assert.rejects(h.call('inspect', { id }), /permission is off/);
  for (let i = 0; i < 3; i++) { h.tick(60); h.fire('agent_settled'); }
  assert.deepEqual(h.sent, ['Review', 'Review', 'Review']);
  h.restart('other');
  assert.deepEqual((await h.call('permissions')).allowed, []);
  h.restart('main');
  await h.menu('Main model permissions', 'Reset', 'Back');
  assert.deepEqual((await h.call('permissions')).allowed, []);
});

test('operator schedules: independent grants, lock, stable ID and run limits', async t => {
  const h = setup(t)();
  await h.add();
  await h.grant('View', 'Disable');
  const [{ id, creator }] = (await h.call('list')).schedules;
  assert.equal(creator, 'Operator');
  h.tick(60);
  await h.call('disable', { id });
  h.fire('agent_settled');
  assert.match(h.history()[0], /Settled/);
  await h.grant('Enable', 'Edit', 'Delete');
  await h.call('enable', { id });
  assert.equal((await h.call('inspect', { id })).remaining, 1);
  await assert.rejects(h.call('edit', { id, ...recurring }), /Pause/);
  await h.menu('1.', 'Pause and lock');
  h.restart();
  for (const action of ['enable', 'edit', 'delete']) await assert.rejects(h.call(action, { id }), /unlock/);
  await h.menu('1.', 'Unlock');
  await h.call('edit', { ...recurring, id, runs: 1 });
  const job = await h.call('inspect', { id });
  assert.equal(job.status, 'paused');
  assert.equal(job.prompt, 'Review');
  assert.equal(job.creator, 'Operator');
  await h.call('enable', { id }); h.tick(60); h.fire('agent_settled');
  await assert.rejects(h.call('enable', { id }), /runs left/);
  await h.call('delete', { id });
  assert.deepEqual((await h.call('list')).schedules, []);
});

test('invalid inputs and stale grants do not authorize a schedule', async t => {
  const open = setup(t), h = open();
  await h.grant('Create', 'View');
  for (const invalid of [{ minutes: 0 }, { runs: undefined }, { runs: 0 }, { prompt: ' /repeat' }, { cron: '* * * * *' }]) {
    await assert.rejects(h.call('create', { ...recurring, ...invalid }));
  }
  const other = open();
  await h.menu('Main model permissions', 'Reset', 'Back');
  await assert.rejects(other.call('list'), /unavailable/);
  await assert.rejects(other.call('create', recurring), /unavailable/);
});

test('calendar: local time, leap days, monthly skips, weekdays, cron steps and validation', () => {
  const next = (cron, after = start) => stamp(nextTime({ kind: 'calendar', cron }, after));
  assert.equal(localTime('2026-02-29 09:00'), undefined);
  assert.equal(next('0 9 * * *'), '2026-01-02 09:00');
  assert.equal(next('0 9 * * 1-5', localTime('2026-01-02 11:30')), '2026-01-05 09:00');
  assert.equal(next('0 10 * * 7'), '2026-01-04 10:00');
  assert.equal(next('0 9 31 * *', localTime('2026-01-31 09:00')), '2026-03-31 09:00');
  assert.equal(next('0 9 29 2 *'), '2028-02-29 09:00');
  assert.equal(next('*/15 9,12 * * *'), '2026-01-01 09:15');
  for (const cron of ['* *', '99 9 * * *', '*/0 * * * *', '0 0 30 2 *', '0 0 * * 8']) assert.throws(() => next(cron));
  assert.equal(advance({ kind: 'interval', minutes: 5 }, start, start + 610000), start + 900000);
});

test('busy ticks merge, pending messages and drafts take priority, finite schedules stop', async t => {
  const h = setup(t)();
  await h.add();
  h.ctx.isIdle = () => false;
  h.tick(185);
  h.ctx.isIdle = () => true;
  h.ctx.hasPendingMessages = () => true;
  h.tick(2);
  h.ctx.hasPendingMessages = () => false;
  h.ctx.ui.getEditorText = () => 'draft';
  h.tick(2);
  assert.deepEqual(h.sent, []);
  h.ctx.ui.getEditorText = () => '';
  h.tick(1);
  assert.deepEqual(h.sent, ['Do Check']);
  h.fire('agent_settled'); h.tick(49);
  assert.equal(h.sent.length, 1);
  h.tick(1); h.fire('agent_settled'); h.tick(180);
  assert.equal(h.sent.length, 2);
  await h.menu(); assert.match(h.screens.at(-1), /Check · Complete/);
});

test('one chat only: reopening requires approval for missed runs; no burst or automatic replay', async t => {
  const h = setup(t)();
  await h.add(); h.restart('other'); h.tick(186); await h.menu();
  assert.doesNotMatch(h.screens.at(-1), /Check/);
  h.restart('main'); h.tick(5);
  assert.deepEqual(h.sent, []);
  assert.match(h.notices.at(-1), /Missed/);
  await h.menu('Review', '1.', 'Run missed', false, 'Back'); h.tick(2);
  assert.deepEqual(h.sent, []);
  await h.menu('Review', '1.', 'Run missed', true); h.tick(1);
  assert.deepEqual(h.sent, ['Do Check']);
  h.fire('agent_settled'); h.tick(46);
  assert.equal(h.sent.length, 2);
});

test('missed one-time run stays available until dismissed; paused schedules survive restart', async t => {
  const h = setup(t)();
  await h.menu('Add', 'Once', 'Hello', 'Once', '2026-01-01 09:01', true);
  await h.add(); await h.menu('2.', 'Pause');
  h.fire('session_shutdown'); h.tick(90); h.restart();
  await h.menu('1.', 'Dismiss'); h.tick(100); h.restart(); await h.menu();
  assert.match(h.screens.at(-1), /Once · Complete/);
  assert.match(h.screens.at(-1), /Check · Paused/);
  await h.menu('2.', 'Resume', true); h.tick(60);
  assert.deepEqual(h.sent, ['Do Check']);
  h.fire('agent_settled'); await h.menu('2.', 'Delete', true); h.tick(60);
  assert.equal(h.sent.length, 1);
});

test('common readiness blocks scheduled work for posts but not for private activity', async t => {
  const h = setup(t)();
  const hooks = {};
  h.ctx.sessionManager.getBranch = () => [];
  readiness({ events: h.events, on: (key, fn) => { hooks[key] = fn; }, registerCommand() {} });
  hooks.session_start({}, h.ctx);
  t.after(() => hooks.session_shutdown());
  const start = activities(h.pi);
  start('private conversation', 'A');
  h.events.emit('narada:participant-work', new Promise(() => {}));
  const delivered = start('publication', 'B');
  await h.add(); h.tick(61);
  assert.deepEqual(h.sent, []);
  delivered(); h.tick(1);
  assert.deepEqual(h.sent, ['Do Check']);
});

test('participant and repeat work delay independent jobs; dispatch one at a time', async t => {
  const h = setup(t)();
  await h.add('First'); await h.add('Second');
  let release;
  h.events.emit('narada:participant-work', new Promise(resolve => { release = resolve; }));
  h.tick(60); release(); await Promise.resolve();
  h.events.once('narada:scheduler-check', hold => hold()); h.tick(1);
  assert.deepEqual(h.sent, []);
  h.tick(5); assert.deepEqual(h.sent, ['Do First']);
  h.fire('agent_settled'); h.tick(1); assert.deepEqual(h.sent, ['Do First', 'Do Second']);
});

test('dialogs defer work; a failed dispatch consumes one run without an immediate retry', async t => {
  const h = setup(t)();
  await h.add();
  let attempts = 0;
  h.pi.sendUserMessage = () => { attempts++; throw Error('Unavailable'); };
  h.fire('ui_prompt_start'); h.tick(65);
  assert.equal(attempts, 0);
  h.fire('ui_prompt_end'); h.tick(5);
  assert.equal(attempts, 1);
  assert.match(h.notices.at(-1), /No automatic retry/);
  h.restart(); h.tick(50);
  assert.equal(attempts, 2);
  h.tick(120);
  assert.equal(attempts, 2);
});

test('one-time failure survives restart and allows one confirmed retry without resetting the schedule', async t => {
  const h = setup(t)();
  const send = h.pi.sendUserMessage;
  h.pi.sendUserMessage = () => { throw Error('Unavailable'); };
  await h.menu('Add', 'Once', 'Hello', 'Once', '2026-01-01 09:01', true);
  h.tick(60); h.restart(); await h.menu();
  assert.match(h.screens.at(-1), /Once · Failed to start/);
  h.pi.sendUserMessage = send;
  await h.menu('1.', 'Retry failed', false, 'Back'); h.tick(60);
  assert.deepEqual(h.sent, []);
  await h.menu('1.', 'Retry failed', true); h.tick(1);
  h.fire('agent_settled'); h.restart(); h.tick(120); await h.menu();
  assert.deepEqual(h.sent, ['Hello']);
  assert.match(h.screens.at(-1), /Once · Complete/);
  const history = h.history();
  assert.equal(history.length, 2);
  assert.match(history[0], /Manual retry · Settled/);
  assert.match(history[1], /Once · Failed to start/);
});

test('a start without confirmation is not a failed start and offers no retry', async t => {
  const h = setup(t)();
  h.pi.sendUserMessage = () => {};
  await h.menu('Add', 'Once', 'Hello', 'Once', '2026-01-01 09:01', true);
  h.tick(60); await h.menu(); assert.match(h.screens.at(-1), /Once · Starting/);
  h.tick(31); h.restart(); await h.menu('1.', 'Back');
  const detail = h.screens.at(-2);
  assert.match(detail, /Start unconfirmed/);
  assert.match(detail, /duplicate work/);
  assert.doesNotMatch(detail, /Retry failed start|Complete/);
});

test('restart after reservation does not silently complete or replay a prompt', async t => {
  const h = setup(t)();
  h.pi.sendUserMessage = () => {};
  await h.menu('Add', 'Once', 'Hello', 'Once', '2026-01-01 09:01', true);
  h.tick(60); h.restart(); await h.menu();
  assert.match(h.screens.at(-1), /Once · Start unconfirmed/);
});

test('approval expires on shutdown; a new future tick does not replay a missed tick', async t => {
  const h = setup(t)();
  await h.add(); h.fire('session_shutdown'); h.tick(65); h.restart();
  await h.menu('1.', 'Run missed', true); h.restart(); h.tick(50);
  assert.deepEqual(h.sent, []);
  h.tick(5); h.fire('agent_settled');
  assert.deepEqual(h.sent, ['Do Check']);
  await h.menu(); assert.match(h.screens.at(-1), /Review missed runs \(1\)/);
});

test('plain prompts only, explicit consent, edit and safe duplicate-window claims', async t => {
  const open = setup(t), h = open();
  await h.menu('Add', 'Test', '/quit');
  await h.menu('Add', 'Test', 'Question', 'Every N minutes', '1', 'Until paused', false);
  h.tick(60); assert.deepEqual(h.sent, []);
  await h.add(); await h.menu('1.', 'Edit', 'New', 'Updated', 'Every N minutes', '1', 'Until paused', true);
  const other = open(); h.tick(60);
  assert.deepEqual([...h.sent, ...other.sent], ['Updated']);
  assert.ok([...h.notices, ...other.notices].some(n => n.includes('other windows')));
});
