import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { changeClaim, claimNext, currentClaim } from '../src/claims.ts';
import { createProject, createTask } from '../src/core.ts';
import { openStore } from '../src/database.ts';
import { changeDependency, dependencies } from '../src/dependencies.ts';
import { addComment, getTask, listComments, taskHistory, updateTask, VersionConflict } from '../src/tickets.ts';

const actor = { actor: 'agent', sessionId: 'abc', source: 'test' };
async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'places-tickets-'));
  const store = await openStore(home);
  t.after(() => {
    store.db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = createProject(store, { key: 'PL', name: 'Places' }, actor);
  const add = (name: string, status = 'todo', ready = true) => createTask(store, 'PL', { name, status, ready }, actor).id;
  return { store, project, add };
}

test('comments retain attribution, without invalidating an editor; stale writes return current contents', async t => {
  const { store, add } = await setup(t);
  const id = add('Initial');
  const markdown = '**Checking**\n\n- [x] Tests';
  addComment(store, id, markdown, actor);
  assert.throws(() => addComment(store, id, '  ', actor), /empty/);
  const changed = updateTask(store, id, 1, { name: 'New', description: 'Draft', ready: false, properties: { level: 2 } }, actor);
  assert.equal(changed.version, 2);
  assert.deepEqual(changed.properties, { level: 2 });
  assert.equal(changed.ready, false);
  assert.throws(() => updateTask(store, id, 1, { name: 'Old' }, actor),
    (e: unknown) => e instanceof VersionConflict && e.current.name === 'New');
  const [comment] = listComments(store, id);
  assert.deepEqual([comment.author, comment.body], ['agent', markdown]);
  assert.equal(getTask(store, id).description, 'Draft');
  assert.deepEqual(taskHistory(store, id).map(e => e.type), [
    'places:task.created', 'places:comment.created', 'places:task.updated', 'places:task.ready_changed',
  ]);
});

test('movement, stable anchors, rebalancing and no-op drops do not invent status events', async t => {
  const { store, add } = await setup(t);
  const first = add('First');
  const last = add('Last');
  const moved = add('Move', 'backlog');
  const task = updateTask(store, moved, 1, { status: 'todo', beforeId: last }, actor);
  assert.equal(task.position, 1536);
  assert.equal(updateTask(store, moved, 2, { beforeId: last }, actor).version, 2);
  const top = updateTask(store, moved, 2, { beforeId: first }, actor);
  assert.equal(top.status_entered_at, task.status_entered_at);
  assert.equal(top.position, 512);
  assert.throws(() => updateTask(store, moved, 3, { status: 'review', beforeId: first }, actor), /Drop target/);
  assert.throws(() => updateTask(store, moved, 3, { status: 'invalid' }, actor), /Unknown status/);
  assert.deepEqual(taskHistory(store, moved).map(e => e.type), [
    'places:task.created', 'places:task.status_changed', 'places:task.reordered',
  ]);
  let head = moved;
  for (let i = 0; i < 16; i++) {
    const id = add(`Extra ${i}`);
    updateTask(store, id, 1, { beforeId: head }, actor);
    head = id;
  }
  const rows = store.db.prepare('SELECT id, position FROM tasks ORDER BY position').all();
  assert.equal(rows[0].id, head);
  assert.equal(new Set(rows.map(r => r.position)).size, rows.length);
  assert.deepEqual(rows.slice(-3).map(r => r.id), [moved, first, last]);
  assert.equal(updateTask(store, moved, 3, { beforeId: null }, actor).position > getTask(store, last).position, true);
});

test('dependencies reject cycles, duplicates, self and cross-project links; archive does not resolve a blocker', async t => {
  const { store, add } = await setup(t);
  const a = add('A'), b = add('B'), c = add('C');
  createProject(store, { key: 'X', name: 'Other' }, actor);
  const other = createTask(store, 'X', { name: 'X' }, actor);
  changeDependency(store, a, b, 'add', actor);
  changeDependency(store, b, c, 'add', actor);
  assert.throws(() => changeDependency(store, c, a, 'add', actor), /cycle/);
  assert.throws(() => changeDependency(store, a, b, 'add', actor), /already/);
  assert.throws(() => changeDependency(store, a, a, 'add', actor), /itself/);
  assert.throws(() => changeDependency(store, a, other.id, 'add', actor), /same project/);
  assert.equal(dependencies(store, b).blocks[0].id, a);
  updateTask(store, b, 1, { archived: true }, actor);
  assert.equal(dependencies(store, a).blockers[0].id, b);
  assert.equal(claimNext(store, 'PL', actor, { taskId: a }), null);
  changeDependency(store, a, b, 'remove', actor);
  assert.equal(dependencies(store, a).effectivelyBlocked, false);
  assert.equal(taskHistory(store, a).at(-1)?.type, 'places:dependency.removed');
  assert.equal(updateTask(store, b, 2, { archived: false }, actor).archived_at, null);
});

test('explicit blocks and dependencies remain independent, and blocking records progress and releases ownership', async t => {
  const { store, add } = await setup(t);
  const id = add('Work'), required = add('Prior work', 'backlog');
  assert.equal(claimNext(store, 'PL', actor)?.task.id, id);
  const blocked = updateTask(store, id, 1, { blockedReason: 'Waiting for input' }, actor);
  assert.equal(blocked.ready, true);
  assert.equal(blocked.status, 'todo');
  assert.equal(currentClaim(store, id), undefined);
  assert.equal(listComments(store, id)[0].body, 'Blocked: Waiting for input');
  changeDependency(store, id, required, 'add', actor);
  updateTask(store, required, 1, { status: 'done' }, actor);
  assert.equal(dependencies(store, id).effectivelyBlocked, true);
  assert.equal(claimNext(store, 'PL', actor), null);
  updateTask(store, required, 2, { status: 'backlog' }, actor);
  updateTask(store, id, 2, { blockedReason: null }, actor);
  assert.equal(dependencies(store, id).effectivelyBlocked, true);
  assert.equal(claimNext(store, 'PL', actor), null);
  updateTask(store, required, 3, { status: 'done' }, actor);
  assert.equal(claimNext(store, 'PL', actor)?.task.id, id);
  const event = taskHistory(store, id).find(e => e.type === 'places:task.unblocked');
  assert.equal(event?.changes.before.blocked_reason, 'Waiting for input');
});

test('leases respect custom roles, readiness, ownership, heartbeat and expiry, without logging tokens', async t => {
  const { store, project, add } = await setup(t);
  const path = join(store.home, 'projects', String(project.id), 'config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.workflow.available = ['done'];
  writeFileSync(path, JSON.stringify(config));
  assert.throws(() => claimNext(store, 'PL', actor), /cannot also be available/);
  config.workflow.available = ['review'];
  writeFileSync(path, JSON.stringify(config));
  add('Wrong status');
  add('Not ready', 'review', false);
  const id = add('Ready', 'review');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = claimNext(store, 'PL', actor, { leaseMs: 1000 })!;
  assert.equal(first.task.id, id);
  assert.throws(() => changeClaim(store, id, first.token, 'release', { ...actor, sessionId: 'other' }), /not owned/);
  t.mock.timers.tick(800);
  changeClaim(store, id, first.token, 'heartbeat', actor, 1000);
  t.mock.timers.tick(500);
  assert.equal(claimNext(store, 'PL', actor), null);
  t.mock.timers.tick(500);
  assert.equal(currentClaim(store, id), undefined);
  assert.throws(() => changeClaim(store, id, first.token, 'heartbeat', actor), /expired/);
  const second = claimNext(store, 'PL', actor)!;
  assert.throws(() => changeClaim(store, id, first.token, 'release', actor), /not owned/);
  changeClaim(store, id, second.token, 'release', actor);
  assert.equal(currentClaim(store, id), undefined);
  const history = taskHistory(store, id);
  assert.ok(!JSON.stringify(history).includes(first.token));
  assert.deepEqual(history.slice(1).map(e => e.type), ['places:claim.acquired', 'places:claim.heartbeat',
    'places:claim.expired', 'places:claim.acquired', 'places:claim.released']);
});

test('schema 1 upgrades in place without losing prior tickets, history, or numbering', async t => {
  const home = mkdtempSync(join(tmpdir(), 'places-upgrade-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const old = await openStore(home);
  try {
    createProject(old, { name: 'Existing', key: 'PL' }, actor);
    createTask(old, 'PL', { name: 'Original' }, actor);
    // Remove the objects added after schema 1, leaving the original tables intact.
    old.db.exec(`DROP TABLE hook_trust; DROP TABLE hook_runs; ALTER TABLE events DROP COLUMN runtime_id;
      DROP TABLE comments; DROP TABLE dependencies; DROP TABLE claims;
      DROP INDEX task_history; ALTER TABLE projects DROP COLUMN version; PRAGMA user_version=1`);
  } finally { old.db.close(); }
  const upgraded = await openStore(home);
  try {
    assert.equal(getTask(upgraded, 1).name, 'Original');
    addComment(upgraded, 1, 'After upgrade', actor);
    assert.deepEqual(taskHistory(upgraded, 1).map(e => e.type), ['places:task.created', 'places:comment.created']);
    assert.equal(createTask(upgraded, 'PL', { name: 'Next' }, actor).key, 'PL-2');
    assert.equal(upgraded.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { upgraded.db.close(); }
});

test('failure on the last event rolls back task, comment, earlier events and ownership', async t => {
  const { store, add } = await setup(t);
  const id = add('Untouched');
  claimNext(store, 'PL', actor);
  store.db.exec(`CREATE TRIGGER fail_release BEFORE INSERT ON events WHEN new.type='places:claim.released'
    BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
  assert.throws(() => updateTask(store, id, 1, { blockedReason: 'Bad' }, actor), /test failure/);
  assert.equal(taskHistory(store, id).length, 2);
  assert.equal(getTask(store, id).blocked, false);
  assert.equal(listComments(store, id).length, 0);
  assert.ok(currentClaim(store, id));
});

test('four processes racing on one ticket produce one claim and one versioned edit', { timeout: 20000 }, async t => {
  const { store, add } = await setup(t);
  const id = add('Shared');
  const workers = Array.from({ length: 4 }, () => fork(new URL('./race.ts', import.meta.url), [store.home, 'PL', String(id)]));
  const exits = workers.map(w => once(w, 'exit'));
  const signal = AbortSignal.timeout(10000);
  try {
    await Promise.all(workers.map(w => once(w, 'message', { signal })));
    const results = workers.map(w => once(w, 'message', { signal }));
    workers.forEach(w => w.send('start'));
    const replies = await Promise.all(results);
    assert.equal(replies.filter(([r]) => r.claimed).length, 1);
    assert.equal(replies.filter(([r]) => r.edited).length, 1);
    assert.equal(getTask(store, id).version, 2);
    assert.equal(taskHistory(store, id).length, 3);
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0);
  } finally {
    for (const w of workers) if (w.exitCode === null) w.kill();
    await Promise.allSettled(exits);
  }
});
