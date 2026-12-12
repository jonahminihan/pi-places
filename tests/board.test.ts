import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { boardColumns, noFilter, saveTicket, ticketsFor, type Draft } from '../src/board.ts';
import { claimNext } from '../src/claims.ts';
import { createProject, createTask } from '../src/core.ts';
import { openStore } from '../src/database.ts';
import { changeDependency, dependencies } from '../src/dependencies.ts';
import { projects } from '../src/projects.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { addComment, getTask, listComments, updateTask } from '../src/tickets.ts';

const origin = { actor: 'test', source: 'board' };
async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'places-board-'));
  const store = await openStore(home);
  t.after(() => { store.db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  createProject(store, { key: 'PL', name: 'Board' }, origin);
  const project = projects(store)[0];
  const add = (name: string, status = 'todo') => createTask(store, 'PL', { name, status, ready: true }, origin).id;
  return { store, project, add, config: settings(store, project).config };
}

test('completion uses workflow IDs and entry time, with a deterministic limit and searchable older pages', async t => {
  const { store, project, add, config } = await setup(t);
  const custom = { ...config, statuses: [...config.statuses, { id: 'shipped', label: 'Released' }],
    workflow: { ...config.workflow!, completed: ['shipped'] } };
  saveSettings(store, settings(store, project), custom);
  const completed = () => boardColumns(store, project, custom, noFilter).at(-1)!;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal(completed().total, 0);
  const first = add('First', 'shipped');
  for (let n = 2; n <= 20; n++) add(`Number ${n}`, 'shipped');
  assert.equal(completed().cards.length, 20);
  const newest = add('Newest', 'shipped');
  assert.deepEqual([completed().total, completed().cards.length, completed().cards[0].id], [21, 20, newest]);
  t.mock.timers.tick(1000);
  addComment(store, first, 'Follow up', origin);
  updateTask(store, first, 1, { name: 'Renamed' }, origin);
  assert.equal(completed().cards.some(c => c.id === first), false);
  assert.equal(ticketsFor(store, project, custom, 'shipped', noFilter, 1).cards[0].name, 'Renamed');
  assert.equal(ticketsFor(store, project, custom, 'shipped', { query: 'RENAME', mode: 'all' }).total, 1);
  updateTask(store, first, 2, { status: 'todo' }, origin);
  assert.equal(completed().total, 20);
  updateTask(store, first, 3, { status: 'shipped' }, origin);
  assert.equal(completed().cards[0].id, first);
});

test('all board filters, claims, archive and removed status visibility', async t => {
  const { store, project, config, add } = await setup(t);
  const a = add('Depends'), b = add('Blocked'), c = add('Working');
  changeDependency(store, a, b, 'add', origin);
  updateTask(store, b, 1, { blockedReason: 'Wait' }, origin);
  assert.equal(claimNext(store, 'PL', origin)?.task.id, c);
  const query = (mode: typeof noFilter.mode) => ticketsFor(store, project, config, 'todo', { query: '', mode });
  assert.deepEqual(query('blocked').cards.map(t => t.id), [a, b]);
  assert.equal(query('ready').total, 3);
  assert.equal(query('claimed').cards[0].owner, 'test');
  updateTask(store, b, 2, { archived: true }, origin);
  assert.equal(ticketsFor(store, project, config, undefined).cards[0].id, b);
  assert.equal(query('blocked').cards[0].id, a);
  const columns = boardColumns(store, project, { ...config, statuses: config.statuses.filter(s => s.id !== 'todo') }, noFilter);
  assert.equal(columns.at(-1)?.label, 'Unknown: todo');
});

test('ticket form saves fields, comments and links together, and detects parallel link changes', async t => {
  const { store, project, add } = await setup(t);
  const parent = add('Parent');
  const draft: Draft = { name: 'Build', description: '**First**\nNext', status: 'todo', ready: true,
    blockedReason: 'Question', requires: ['PL-1', 'PL-99'], properties: { score: 0 } };
  assert.throws(() => saveTicket(store, project, draft, origin), /not found/);
  for (const table of ['dependencies', 'comments']) assert.equal(store.db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM events').get()?.n, 2);
  draft.requires.pop();
  const ticket = saveTicket(store, project, draft, origin);
  assert.equal(ticket.key, 'PL-2');
  assert.equal(ticket.description, draft.description);
  assert.equal(listComments(store, ticket.id).length, 1);
  assert.equal(dependencies(store, ticket.id).requires[0].id, parent);
  changeDependency(store, ticket.id, parent, 'remove', origin);
  assert.throws(() => saveTicket(store, project, { ...draft, name: 'Bad' }, origin,
    { ticket, requires: ['PL-1'] }), /Dependencies changed/);
  assert.equal(getTask(store, ticket.id).name, 'Build');
});
