import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { openStore } from '../src/database.ts';
import { projects } from '../src/projects.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { registerPlacesTools } from '../src/tools.ts';
import { taskHistory, updateTask } from '../src/tickets.ts';

// Exercise the registered execute callbacks with Pi's real argument validator.
// Only the session identity, selection and footer are stand-ins.
async function setup(t: TestContext) {
  const previous = process.env.PLACES_HOME;
  const home = mkdtempSync(join(tmpdir(), 'places-tools-'));
  process.env.PLACES_HOME = home;
  const store = await openStore(home);
  t.after(() => {
    store.db.close();
    if (previous === undefined) delete process.env.PLACES_HOME;
    else process.env.PLACES_HOME = previous;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  function agent(sessionId: string) {
    const tools = new Map<string, ToolDefinition>();
    const pi = { registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI;
    const ctx = { cwd: home, sessionManager: { getSessionId: () => sessionId } } as ExtensionToolContext;
    let selected: number | undefined;
    registerPlacesTools(pi, { selected: () => selected, select: (_, id) => { selected = id; }, footer() {} });
    return async (name: string, args: ToolCall['arguments']) => {
      const tool = tools.get(`places_${name}`)!;
      const input = validateToolArguments(tool, { type: 'toolCall', id: 'test', name: tool.name, arguments: args });
      const result = await tool.execute('test', input, undefined, undefined, ctx);
      const first = result.content[0];
      assert.equal(first.type, 'text');
      const output = JSON.parse(first.text);
      assert.deepEqual(result.structuredContent, output);
      assert.ok(!first.text.includes('"token"'));
      return output.data;
    };
  }
  const call = agent('developer');
  await call('project', { action: 'create', project: 'PL', name: 'Places' });
  await call('project', { action: 'select', project: 'pl' });
  return { store, call, other: agent('reviewer') };
}

test('project scope stays session-local, keys stay unambiguous and config inspection omits hook actions', async t => {
  const { store, call, other } = await setup(t);
  await assert.rejects(other('task_list', {}), /No selected/);
  const before = await call('project', { action: 'get' });
  assert.equal(before.key, 'PL');
  assert.equal(before.initial_config, undefined);
  await call('project', { action: 'update', project: 'PL', version: before.version, name: 'Renamed', properties: { priority: 2 } });
  await assert.rejects(call('project', { action: 'update', project: 'PL', version: 1, name: 'Stale' }), /stale/);
  assert.equal((await call('project', { action: 'get' })).properties.priority, 2);
  await other('project', { action: 'create', project: 'RX', name: 'Rex' });
  await other('project', { action: 'select', project: 'RX' });
  const page = await call('project', { action: 'list', limit: 1 });
  assert.equal(page.nextOffset, 1);
  assert.equal(page.current, 'PL');
  assert.equal((await other('task_create', { name: 'Other' })).key, 'RX-1');
  const ticket = await call('task_create', { name: 'Local', properties: { count: 0, tags: ['a'] } });
  assert.equal(ticket.key, 'PL-1');
  await assert.rejects(call('task_get', { key: '1' }));
  await assert.rejects(call('claim', { action: 'acquire', project: 'PL', key: 'RX-1' }), /disagree/);
  await assert.rejects(call('dependency', { action: 'add', key: 'PL-1', requires: 'RX-1' }), /same project/);
  assert.equal((await other('task_get', { key: 'pl-1' })).name, 'Local');
  const updated = await call('task_update', { key: 'PL-1', version: 1, properties: { count: 3 } });
  assert.deepEqual(updated.properties, { count: 3, tags: ['a'] });
  assert.equal((await call('project', { action: 'auto' })).current, null);
  const edit = settings(store, projects(store)[0]);
  const hook = { when: { to: 'done' }, action: { command: 'private-action' } };
  saveSettings(store, edit, { ...edit.config, hooks: [hook] });
  assert.ok(!JSON.stringify(await call('project', { action: 'get', project: 'PL' })).includes('private-action'));
});

test('custom workflow: race, guarded work, heartbeat, handoff and independent review', async t => {
  const { store, call, other } = await setup(t);
  const edit = settings(store, projects(store)[0]);
  saveSettings(store, edit, {
    initialStatus: 'idea', statuses: ['idea','queued','building','qa','released'].map(id => ({ id, label: id.toUpperCase() })),
    workflow: { available: ['queued'], working: 'building', review: 'qa', completed: ['released'] },
  });
  const { workflow } = await call('project', { action: 'get' });
  const ticket = await call('task_create', { name: 'Build', ready: true, status: workflow.available[0] });
  const key = ticket.key;
  const acquire = { action: 'acquire', project: 'PL' };
  const replies = await Promise.all([call('claim', acquire), other('claim', acquire)]);
  assert.equal(replies.filter(r => r.acquired).length, 1);
  const [owner, reviewer] = replies[0].acquired ? [call, other] : [other, call];
  await assert.rejects(reviewer('claim', { action: 'release', key }), /not owned/);
  await assert.rejects(reviewer('comment', { key, body: 'oops', requireClaim: true }), /not owned/);
  const move = { key, version: 1, requireClaim: true, status: workflow.working };
  await owner('task_move', move);
  await owner('claim', { action: 'heartbeat', key });
  await owner('comment', { key, body: 'Tests passing', requireClaim: true });
  await assert.rejects(owner('task_move', move), /changed/);
  await owner('task_move', { ...move, version: 2, status: workflow.review });
  await owner('claim', { action: 'release', key });
  await assert.rejects(owner('task_move', { ...move, version: 3 }), /not owned/);
  const review = await reviewer('claim', { action: 'acquire', role: 'review', key });
  assert.equal(review.ticket.key, key);
  await reviewer('task_move', { ...move, version: 3, status: workflow.completed[0] });
  assert.equal((await reviewer('task_get', { key })).claim, null);
  const history = taskHistory(store, ticket.id);
  assert.equal(history.filter(e => e.type === 'places:task.status_changed').length, 3);
  assert.ok(history.every(e => e.source === 'tool' && e.session_id));
  assert.ok(!JSON.stringify(history).includes('"token"'));
});

test('blockers, comments, dependencies, archive, search, pagination and UI event parity', async t => {
  const { store, call } = await setup(t);
  const first = await call('task_create', { name: 'One', ready: true, status: 'todo' });
  const second = await call('task_create', { name: 'Two', ready: true, status: 'todo', requires: [first.key] });
  const key = second.key;
  assert.equal((await call('task_get', { key })).effectivelyBlocked, true);
  assert.equal((await call('task_list', { blocked: true, query: 'Two' })).items[0].key, key);
  assert.equal((await call('task_list', { limit: 1 })).nextOffset, 1);
  assert.equal((await call('task_list', { limit: 1, offset: 1 })).items[0].key, first.key);
  await call('dependency', { key, requires: first.key, action: 'remove' });
  await call('task_move', { key, version: 1, status: 'todo', before: first.key });
  assert.equal((await call('claim', { action: 'acquire' })).ticket.key, key);
  await call('task_update', { key, version: 2, blockedReason: 'Waiting', requireClaim: true });
  assert.equal((await call('task_get', { key })).claim, null);
  await call('comment', { key, body: 'Answer' });
  assert.equal((await call('history', { key, kind: 'comments', limit: 1 })).items[0].body, 'Answer');
  assert.equal((await call('history', { key, kind: 'comments', offset: 1 })).items[0].body, 'Blocked: Waiting');
  await call('task_update', { key, version: 3, unblock: true });
  await call('task_archive', { key, version: 4, action: 'archive' });
  assert.equal((await call('task_list', { archived: true })).items[0].key, key);
  await call('task_archive', { key, version: 5, action: 'restore' });
  await call('task_move', { key, version: 6, status: 'inprogress' });
  updateTask(store, first.id, 1, { status: 'inprogress' }, { actor: 'user', source: 'ui' });
  const history = await call('history', { key, kind: 'history' });
  const ui = taskHistory(store, first.id).at(-1)!;
  assert.equal(history.items[0].type, ui.type);
  assert.equal(history.items[0].changes.after.status, ui.changes.after.status);
  assert.equal(history.items.filter((e: {type: string}) => e.type === ui.type).length, 1);
});
