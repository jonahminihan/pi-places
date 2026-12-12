import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createProject, createTask } from '../src/core.ts';
import { openStore, transaction } from '../src/database.ts';
import { type DeliveredEvent, eventCursor, latestEvent, readEvents } from '../src/events.ts';
import { controlJob, deliverCommand, deliverNext, finishNotification, jobHistory, reserveNotification, startNotification } from '../src/jobs.ts';
import { projects } from '../src/projects.ts';
import { enqueueMatches, notificationRule, parseRule, setTrust } from '../src/rules.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { updateTask } from '../src/tickets.ts';

const actor = { actor: 'user', source: 'ui', sessionId: 's1' };
const rule = { id: 'ready', enabled: true, event: 'places:task.status_changed', action: { type: 'notify' },
  when: { from: ['backlog'], to: 'todo', ready: true, actor: ['user'], source: 'ui', properties: { level: [1, 2] } } };

async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'places-hooks-'));
  const a = await openStore(home, 'a');
  const b = await openStore(home, 'b');
  t.after(() => {
    if (a.db.isOpen) a.db.close();
    if (b.db.isOpen) b.db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  createProject(a, { key: 'PL', name: 'Places' }, actor);
  const project = projects(a)[0];
  const edit = settings(a, project);
  saveSettings(a, edit, { ...edit.config, hooks: [rule] }, undefined, actor);
  const enable = (value = true) => {
    const global = settings(a);
    saveSettings(a, global, global.config, value);
  };
  const create = (level = 1, status = 'backlog') => createTask(a, 'PL', { name: 'Ticket', ready: true, properties: { level }, status }, actor).id;
  const move = (id: number) => updateTask(a, id, 1, { status: 'todo' }, actor);
  const jobs = () => b.db.prepare('SELECT * FROM hook_runs ORDER BY id').all();
  return { a, b, project, enable, create, move, jobs };
}

test('cursor starts at head, delivers committed snapshots only, and does not replay on restart', async t => {
  const { a, b, enable, create, move, jobs } = await setup(t);
  enable();
  const seen: DeliveredEvent[] = [];
  const poll = eventCursor(b, e => seen.push(e));
  const id = create();
  assert.throws(() => transaction(a.db, () => {
    move(id);
    poll();
    assert.equal(jobs().length, 0);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, 'places:task.created');
  assert.deepEqual(seen[0].changes.after?.properties, { level: 1 });
  move(id);
  updateTask(a, id, 2, { status: 'done' }, actor);
  poll(); poll();
  assert.deepEqual(seen.map(e => e.changes.status?.to), [undefined, 'todo', 'done']);
  assert.ok(seen.every(e => e.delivery === 'remote' && e.version === 1 && e.task?.key === 'PL-1'));
  assert.equal(jobs().length, 1);
  eventCursor(b, () => assert.fail('old event replayed'))();
  assert.equal(readEvents(a, 0)[1].type, 'places:project.config_changed');
  assert.deepEqual(readEvents(a, 0)[1].changes.after, { sections: ['hooks'] });
});

test('opt-in, filters, no-op and creation semantics, unique enqueue and recursive suppression', async t => {
  const { a, enable, create, move, jobs } = await setup(t);
  move(create()); // disabled at event time
  enable();
  create(1, 'todo'); // creation is not a transition
  move(create(3)); // filter mismatch
  const same = create();
  updateTask(a, same, 1, { status: 'backlog' }, actor);
  updateTask(a, same, 1, { status: 'todo' }, { ...actor, source: 'tool' });
  assert.equal(jobs().length, 0);
  const child = create();
  const poll = eventCursor(a, e => {
    assert.equal(e.delivery, 'local');
    if (e.type === rule.event) move(child);
  });
  move(create());
  const event = latestEvent(a);
  transaction(a.db, () => enqueueMatches(a, event, 1, rule.event));
  poll();
  assert.equal(readEvents(a, event)[0].parentEventId, event);
  assert.equal(jobs().length, 1);
  assert.equal(notificationRule({ ...rule, when: { destination: 'todo' } }), undefined);
  assert.equal(notificationRule({ ...rule, action: { type: 'command' } }), undefined);
  assert.equal(notificationRule({ ...rule, enabled: 'true' }), undefined);
});

test('new worker drains durable work after restart; notifier failure is redacted and never rolls back a move', async t => {
  const { a, b, enable, move, create, jobs } = await setup(t);
  enable();
  move(create());
  a.db.close();
  const worker = await openStore(b.home, 'new-runtime');
  try {
    let observed: unknown;
    deliverNext(worker, message => {
      observed = { message, transaction: worker.db.isTransaction };
      throw new Error('sensitive output');
    });
    assert.deepEqual(observed, { message: 'Places · ready · PL-1 · backlog → todo', transaction: false });
    assert.equal(jobs()[0].state, 'failed');
    assert.equal(worker.db.prepare('SELECT status FROM tasks').get()?.status, 'todo');
    assert.doesNotMatch(JSON.stringify([jobs(), readEvents(b, 0)]), /sensitive output/);
    let repeats = 0;
    deliverNext(b, () => repeats++);
    assert.equal(repeats, 0);
    controlJob(b, 1, 1, 'retry', actor);
    deliverNext(b, () => repeats++);
    assert.equal(repeats, 1);
    assert.equal(jobHistory(b, 1)[0].state, 'completed');
    assert.throws(() => controlJob(b, 1, 1, 'retry', actor), /state changed/);
  } finally { worker.db.close(); }
});

test('disabled, changed and invalid rules cancel queued delivery without a side effect', async t => {
  const { a, b, project, enable, move, create, jobs } = await setup(t);
  enable();
  move(create()); move(create()); move(create());
  const noDelivery = () => assert.fail('canceled notification delivered');
  enable(false);
  deliverNext(b, noDelivery);
  enable();
  const edit = settings(a, project);
  saveSettings(a, edit, { ...edit.config, hooks: [{ ...rule, when: { to: 'review' } }] });
  deliverNext(b, noDelivery);
  writeFileSync(edit.file, '{malformed');
  deliverNext(b, noDelivery);
  assert.deepEqual(jobs().map(j => j.state), ['canceled','canceled','canceled']);
});

test('expired reservations can be reclaimed but interrupted delivery is ambiguous and never automatically repeated', async t => {
  const { a, b, enable, move, create, jobs } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  enable();
  move(create());
  const first = reserveNotification(a)!;
  assert.equal(reserveNotification(b), undefined);
  t.mock.timers.tick(31000);
  const replacement = reserveNotification(b)!;
  assert.throws(() => startNotification(a, first), /lease/);
  assert.match(startNotification(b, replacement)!.idempotencyKey, /^places:\d+:ready$/);
  // Simulate a crash after an external effect but before recording success.
  t.mock.timers.tick(31000);
  assert.equal(reserveNotification(a), undefined);
  assert.throws(() => finishNotification(b, replacement, true), /lease/);
  assert.equal(jobs()[0].state, 'ambiguous');
  assert.equal(jobs()[0].attempts, 2);
  assert.equal(readEvents(a, 0).at(-1)?.type, 'places:hook.ambiguous');
  controlJob(a, 1, 1, 'retry', actor);
  const lease = reserveNotification(a)!;
  controlJob(b, 1, 1, 'cancel', actor);
  assert.throws(() => startNotification(a, lease), /lease/);
  assert.equal(jobs()[0].state, 'canceled');
});

async function commands(t: TestContext) {
  const env = await setup(t);
  const { a, project } = env;
  env.enable();
  const configure = (args: string[], timeoutMs = 5000, retries = 0) => {
    const hook = { ...rule, action: { type: 'command', executable: process.execPath, args, timeoutMs, retries } };
    const edit = settings(a, project);
    saveSettings(a, edit, { ...edit.config, hooks: [hook] });
    return parseRule(hook)!;
  };
  return { ...env, configure, signal: new AbortController().signal };
}

test('commands require exact trust, recheck queued definitions, and run the local example with JSON stdin', async t => {
  const { a, b, configure, signal, jobs, create, move } = await commands(t);
  const demo = resolve('examples/record-event.mjs');
  const hook = configure([demo]);
  assert.equal(parseRule({ ...hook, action: { type: 'command', executable: 'node', args: [] } }), undefined);
  move(create());
  assert.equal(jobs().length, 0);
  setTrust(a, 1, hook, true);
  move(create());
  configure([demo, 'changed']);
  move(create());
  await deliverCommand(b, signal);
  assert.deepEqual(jobs().map(j => j.state), ['canceled']);
  configure([demo]);
  move(create());
  await deliverCommand(b, signal);
  assert.equal(jobs()[1].state, 'completed');
  assert.deepEqual(JSON.parse(readFileSync(join(a.home, 'hooks', 'demo-events.jsonl'), 'utf8')),
    { key: `places:${jobs()[1].event_id}:ready`, task: 'PL-4', type: rule.event });
  setTrust(a, 1, hook, false);
  move(create());
  assert.equal(jobs().length, 2);
});

test('command timeouts, bounded retry, concurrency and cross-session cancellation', async t => {
  const { a, b, configure, signal, jobs, create, move } = await commands(t);
  const args = ['-e', 'process.stdin.resume();setTimeout(()=>{},30000)'];
  setTrust(a, 1, configure(args, 100, 1), true);
  move(create());
  await deliverCommand(a, signal);
  assert.equal(jobs()[0].state, 'pending');
  assert.match(String(jobs()[0].outcome), /timed out/);
  await deliverCommand(b, signal);
  assert.equal(jobs()[0].attempts, 1);
  a.db.exec('UPDATE hook_runs SET available_at=0');
  await deliverCommand(b, signal);
  assert.equal(jobs()[0].state, 'failed');
  setTrust(a, 1, configure(args), true);
  move(create()); move(create());
  const running = deliverCommand(a, signal);
  await deliverCommand(b, signal);
  assert.deepEqual(jobs().map(j => j.state), ['failed','running','pending']);
  controlJob(b, 1, 2, 'cancel', actor);
  await running;
  assert.equal(jobs()[1].state, 'canceled');
  assert.equal(jobs()[2].state, 'pending');
});
