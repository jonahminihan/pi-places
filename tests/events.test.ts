import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createProject, createTask } from '../src/core.ts';
import { openStore, transaction } from '../src/database.ts';
import { type DeliveredEvent, eventCursor, latestEvent, readEvents } from '../src/events.ts';
import { setTrust, controlJob, deliverAction, deliverNext, deliverPrompt, finishNotification, jobDetails, jobHistory, reserveNotification, startNotification } from '../src/jobs.ts';
import { projects } from '../src/projects.ts';
import { dryRun, enqueueMatches, notificationRule, parseRule } from '../src/rules.ts';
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

test('dry run uses committed project events and matching filters without saving, approving or replaying jobs', async t => {
  const { a, enable, create, move, jobs } = await setup(t);
  move(create()); move(create(3));
  createProject(a, { name: 'Other', key: 'OT' }, actor);
  const other = createTask(a, 'OT', { name: 'Elsewhere', ready: true, properties: { level: 1 } }, actor);
  updateTask(a, other.id, 1, { status: 'todo' }, actor);
  const draft = parseRule({ ...rule, action: { type: 'webhook', url: 'https://example.invalid/events' } })!;
  const before = latestEvent(a);
  const changes = () => a.db.prepare('SELECT total_changes() AS n').get()?.n;
  const count = changes();
  const preview = dryRun(a, 1, draft);
  assert.equal(preview.examined, 2);
  assert.deepEqual(preview.hits.map(hit => hit.ticket), ['PL-1']);
  assert.equal(preview.approved, false);
  assert.equal(preview.globalEnabled, false);
  assert.equal(changes(), count);
  assert.equal(latestEvent(a), before);
  enable();
  assert.equal(dryRun(a, 1, draft).globalEnabled, true);
  assert.equal(jobs().length, 0);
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
    const details = jobDetails(b, 1, 1);
    assert.deepEqual(details.history.map(e => e.type), ['places:hook.completed','places:hook.started',
      'places:hook.retry_requested','places:hook.failed','places:hook.started']);
    assert.equal(details.job.attempts, 2);
    assert.doesNotMatch(JSON.stringify(details), /sensitive output|lease_token|signature|session_id/);
    assert.throws(() => jobDetails(b, 2, 1), /Unknown job/);
    assert.throws(() => controlJob(b, 1, 1, 'retry', actor), /state changed/);
  } finally { worker.db.close(); }
});

test('disabled, changed and invalid rules cancel queued delivery without a side effect', async t => {
  const { a, b, project, enable, move, create, jobs } = await setup(t);
  enable();
  move(create()); move(create());
  const lease = reserveNotification(b)!;
  let sent = 0;
  enable(false);
  enable(); // A worker never observed the disabled config on disk.
  assert.throws(() => startNotification(b, lease), /lease/);
  deliverNext(b, () => sent++);
  move(create());
  const edit = settings(a, project);
  saveSettings(a, edit, { ...edit.config, hooks: [{ ...rule, when: { to: 'review' } }] });
  saveSettings(a, settings(a, project), edit.config);
  deliverNext(b, () => sent++);
  move(create());
  writeFileSync(edit.file, '{malformed');
  deliverNext(b, () => sent++);
  assert.equal(sent, 0);
  assert.deepEqual(jobs().map(j => j.state), ['canceled','canceled','canceled','canceled']);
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

async function prompts(t: TestContext) {
  const env = await setup(t);
  const { a, project } = env;
  env.enable();
  const configure = (action: Record<string, string>) => {
    const hook = { ...rule, action: { type: 'prompt', ...action } };
    const edit = settings(a, project);
    saveSettings(a, edit, { ...edit.config, hooks: [hook] });
    const parsed = parseRule(hook, a.home);
    assert.ok(parsed);
    return parsed;
  };
  const sent: [string, unknown][] = [];
  const target = { sessionId: () => 's1', isIdle: () => true, hasModel: () => true,
    send: (text: string, options: unknown) => { sent.push([text, options]); } };
  return { ...env, configure, target, sent };
}

test('prompts require approval and both origin IDs, use follow-up while busy and never expand Pi commands', async t => {
  const { a, b, configure, target, sent, move, create, jobs } = await prompts(t);
  const hook = configure({ text: '/inspect {{ticket}} in {{project}} after {{event}}' });
  move(create());
  assert.equal(jobs().length, 0);
  setTrust(a, 1, hook, true);
  move(create());
  deliverPrompt(b, target);
  deliverPrompt(a, { ...target, sessionId: () => 's2' });
  assert.equal(jobs()[0].state, 'pending');
  assert.equal(jobs()[0].attempts, 0);
  deliverPrompt(a, { ...target, isIdle: () => false });
  deliverPrompt(a, target);
  assert.equal(sent.length, 1);
  assert.match(sent[0][0], /^\[Places automation: ready · PL-2/);
  assert.match(sent[0][0], /\/inspect PL-2 in PL after places:task.status_changed$/);
  assert.deepEqual(sent[0][1], { deliverAs: 'followUp', expandPromptTemplates: false });
  assert.equal(jobs()[0].state, 'completed');
  move(create());
  deliverPrompt(a, target);
  assert.deepEqual(sent[1][1], { expandPromptTemplates: false });
  assert.doesNotMatch(JSON.stringify([jobs(), readEvents(a, 0)]), /\/inspect/);
});

test('revocation cancels pending prompts even when reapproved before the next poll', async t => {
  const { a, b, configure, target, sent, move, create, jobs } = await prompts(t);
  const hook = configure({ text: 'Review {{ticket}}' });
  setTrust(a, 1, hook, true);
  move(create());
  setTrust(b, 1, hook, false);
  setTrust(b, 1, hook, true);
  deliverPrompt(a, target);
  assert.equal(sent.length, 0);
  assert.equal(jobs()[0].state, 'canceled');
  move(create());
  deliverPrompt(a, target);
  assert.equal(sent.length, 1);
});

test('prompt failures are visible, redacted and never fall back to another Pi session', async t => {
  const { a, b, configure, target, sent, move, create, jobs } = await prompts(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  setTrust(a, 1, configure({ text: 'Review {{ticket}}' }), true);
  move(create());
  deliverPrompt(a, { ...target, hasModel: () => false });
  assert.match(String(jobs()[0].outcome), /No model/);
  move(create());
  deliverPrompt(a, { ...target, send: () => { throw new Error('secret error'); } });
  assert.equal(jobs()[1].state, 'failed');
  move(create());
  t.mock.timers.tick(61000);
  deliverPrompt(b, target);
  deliverPrompt(a, target);
  assert.match(String(jobs()[2].outcome), /unavailable/);
  assert.equal(sent.length, 0);
  assert.doesNotMatch(JSON.stringify([jobs(), readEvents(a, 0)]), /secret error/);
});

test('Markdown prompt content is part of trust; invalid templates, unsafe substitutions and agent loops fail closed', async t => {
  const { a, configure, target, sent, move, create, jobs, project } = await prompts(t);
  const file = join(a.home, 'prompts', 'review.md');
  writeFileSync(file, '# Review {{ticket}}');
  const hook = configure({ template: 'review.md' });
  setTrust(a, 1, hook, true);
  move(create());
  writeFileSync(file, 'Changed instructions');
  deliverPrompt(a, target);
  assert.equal(jobs()[0].state, 'canceled');
  move(create());
  assert.equal(jobs().length, 1);
  for (const extra of [{ template: '../review.md' }, { template: 'missing.md' }, { text: '{{description}}' },
    { text: 'x', template: 'review.md' }, { text: 'ok', retries: 1 }]) {
    assert.equal(parseRule({ ...hook, action: { type: 'prompt', ...extra } }, a.home), undefined);
  }
  const edit = settings(a, project);
  const broad = { ...rule, when: { to: 'todo' }, action: { type: 'prompt', template: 'review.md' } };
  saveSettings(a, edit, { ...edit.config, hooks: [broad] });
  setTrust(a, 1, parseRule(broad, a.home)!, true);
  updateTask(a, create(), 1, { status: 'todo' }, { ...actor, source: 'tool' });
  assert.equal(jobs().length, 1);
  move(create());
  deliverPrompt(a, target);
  assert.equal(sent.length, 1);
  assert.match(sent[0][0], /Changed instructions$/);
});

const deliverCommand = (store: Awaited<ReturnType<typeof openStore>>, signal: AbortSignal) => deliverAction(store, 'command', signal);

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

async function webhooks(t: TestContext, handler: RequestListener) {
  const env = await setup(t);
  const { a, b, project } = env;
  env.enable();
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/events`;
  const configure = (extra = {}) => {
    const hook = { ...rule, action: { type: 'webhook', url, retries: 1, ...extra } };
    const edit = settings(a, project);
    saveSettings(a, edit, { ...edit.config, hooks: [hook] });
    const parsed = parseRule(hook);
    assert.ok(parsed);
    return parsed;
  };
  const send = () => deliverAction(b, 'webhook', new AbortController().signal);
  return { ...env, server, url, configure, send };
}

test('webhook validators reject unsafe URLs, inline credentials and unbounded retries without making requests', () => {
  const valid = { type: 'webhook', url: 'https://example.invalid/events' };
  assert.ok(parseRule({ ...rule, action: valid }));
  for (const url of ['http://example.invalid', 'https://user:pass@example.invalid', 'file:///tmp/demo',
    'https://example.invalid/?key=secret', 'https://example.invalid/#test', 'http://127.1', 'http://localhost']) {
    assert.equal(parseRule({ ...rule, action: { ...valid, url } }), undefined);
  }
  for (const extra of [{ bearerEnv: 'PATH' }, { token: 'secret' }, { retries: 4 }, { timeoutMs: 0 }]) {
    assert.equal(parseRule({ ...rule, action: { ...valid, ...extra } }), undefined);
  }
});

test('receiver applies an effect then loses its response; a retry can deduplicate by key', async t => {
  const effects = new Set<string>();
  const keys: string[] = [];
  const { a, configure, send, create, move, jobs } = await webhooks(t, (req, res) => {
    req.resume();
    const key = String(req.headers['idempotency-key']);
    keys.push(key);
    if (!effects.has(key)) {
      effects.add(key); // The receiver committed, but Places never gets its acknowledgement.
      res.destroy();
    } else res.writeHead(204).end();
  });
  setTrust(a, 1, configure(), true);
  move(create());
  await send();
  assert.equal(effects.size, 1);
  assert.equal(jobs()[0].state, 'pending');
  a.db.exec('UPDATE hook_runs SET available_at=0');
  await send();
  const expected = `places:${jobs()[0].event_id}:ready`;
  assert.deepEqual(keys, [expected, expected]);
  assert.equal(effects.size, 1);
  assert.equal(jobs()[0].state, 'completed');
});

test('trusted webhook posts JSON, retries with stable identity and never logs bearer or response data', async t => {
  const received: unknown[] = [];
  const { a, configure, send, create, move, jobs } = await webhooks(t, async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    received.push([req.method, req.url, req.headers.authorization, req.headers['idempotency-key'], JSON.parse(body)]);
    res.writeHead(received.length === 1 ? 503 : 204).end('private response');
  });
  const bearerEnv = `PLACES_WEBHOOK_TEST_${process.pid}`;
  const hook = configure({ bearerEnv });
  move(create());
  assert.equal(jobs().length, 0);
  setTrust(a, 1, hook, true);
  move(create());
  await send();
  assert.equal(jobs()[0].state, 'failed');
  assert.equal(received.length, 0);
  process.env[bearerEnv] = 'private-token';
  t.after(() => { delete process.env[bearerEnv]; });
  move(create());
  const eventId = Number(jobs()[1].event_id);
  await send();
  assert.equal(jobs()[1].state, 'pending');
  a.db.exec('UPDATE hook_runs SET available_at=0');
  await send();
  assert.equal(jobs()[1].state, 'completed');
  const expected = ['POST','/events','Bearer private-token',`places:${eventId}:ready`,readEvents(a, eventId - 1, 1)[0]];
  assert.deepEqual(received, [expected, expected]);
  assert.doesNotMatch(JSON.stringify([jobs(), readEvents(a, 0)]), /private-token|private response/);
});

test('changed destinations fail closed; redirects are not followed, requests time out and can be canceled', async t => {
  const paths: string[] = [];
  const { a, configure, send, create, move, jobs, server, url } = await webhooks(t, (req, res) => {
    paths.push(req.url!);
    req.resume();
    if (paths.length === 1) res.writeHead(307, { location: '/forbidden' }).end();
  });
  setTrust(a, 1, configure(), true);
  move(create());
  configure({ url: url + '/other' });
  await send();
  assert.equal(jobs()[0].state, 'canceled');
  assert.equal(paths.length, 0);
  configure();
  move(create());
  await send();
  assert.equal(jobs()[1].state, 'failed');
  assert.deepEqual(paths, ['/events']);
  setTrust(a, 1, configure({ timeoutMs: 200, retries: 0 }), true);
  move(create());
  await send();
  assert.equal(jobs()[2].outcome, 'Webhook timed out');
  setTrust(a, 1, configure(), true);
  move(create());
  const request = once(server, 'request');
  const running = send();
  await request;
  controlJob(a, 1, 4, 'cancel', actor);
  await running;
  assert.equal(jobs()[3].state, 'canceled');
});
