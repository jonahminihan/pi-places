import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { claimNext, currentClaim } from '../src/claims.ts';
import { createProject, createTask } from '../src/core.ts';
import { openStore } from '../src/database.ts';
import { projects, resolveProject, updateProject } from '../src/projects.ts';
import { emptyStatus, saveSettings, settings } from '../src/settings.ts';
import { getTask, taskHistory, updateTask } from '../src/tickets.ts';
import { fieldValues, validateFields } from '../src/fields.ts';

const origin = { actor: 'user', source: 'test' };
async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'places-projects-'));
  const store = await openStore(home);
  t.after(() => { store.db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 4 }); });
  createProject(store, { key: 'RX', name: 'Rex', properties: { other: true } }, origin);
  return { store, project: projects(store)[0] };
}

test('directory matching respects Windows casing, segment boundaries, ambiguity and session priority', async t => {
  const { project } = await fixture(t);
  const all = [project, { ...project, id: 2, directory: 'C:\\DEV' }, { ...project, id: 3, directory: 'c:\\dev\\places' }];
  assert.equal(resolveProject(all, 'C:\\Dev\\Places\\src')?.id, 3);
  assert.equal(resolveProject(all, 'C:\\Dev\\Places2')?.id, 2);
  assert.equal(resolveProject(all, 'C:\\Development'), undefined);
  assert.equal(resolveProject(all, 'D:\\DEV'), undefined);
  assert.equal(resolveProject(all, 'C:\\Dev\\Places', project.id), project);
  assert.equal(resolveProject([...all, { ...all[2], id: 4 }], 'C:\\dev\\places'), undefined);
});

test('project edits detect stale versions; clearing directory and archiving do not delete tickets', async t => {
  const { store, project } = await fixture(t);
  const ticket = createTask(store, 'RX', { name: 'Keep', status: 'todo', ready: true }, origin);
  assert.ok(claimNext(store, 'RX', origin));
  updateProject(store, project, { name: 'Renamed', directory: store.home }, origin);
  assert.throws(() => updateProject(store, project, { archive: true }, origin), /changed/);
  const [current] = projects(store);
  assert.equal(resolveProject([current], store.home)?.name, 'Renamed');
  assert.deepEqual(current.properties, { other: true });
  updateProject(store, current, { directory: '' }, origin);
  const [cleared] = projects(store);
  assert.equal(cleared.directory, null);
  updateProject(store, cleared, { archive: true }, origin);
  assert.deepEqual(projects(store), []);
  assert.equal(currentClaim(store, ticket.id), undefined);
  assert.equal(store.db.prepare('SELECT name FROM tasks').get()?.name, 'Keep');
  assert.equal(store.db.prepare('SELECT type FROM events ORDER BY id DESC').get()?.type, 'places:project.archived');
});

test('settings preserve external keys and detect stale files; defaults only affect future projects', async t => {
  const { store, project } = await fixture(t);
  const initial = settings(store);
  writeFileSync(initial.file, JSON.stringify({ ...initial.root, external: 'keep' }));
  assert.throws(() => saveSettings(store, initial, initial.config), /changed/);
  const edited = settings(store);
  saveSettings(store, edited, { ...edited.config, initialStatus: 'review' });
  assert.equal(settings(store).root.external, 'keep');
  createProject(store, { key: 'Z', name: 'Zulu' }, origin);
  assert.equal(settings(store, project).config.initialStatus, 'backlog');
  assert.equal(settings(store, projects(store)[1]).config.initialStatus, 'review');
  writeFileSync(initial.file, 'private-value');
  assert.throws(() => settings(store), error => {
    assert.match(String(error), /config.json.*SyntaxError/);
    assert.doesNotMatch(String(error), /private-value/);
    return true;
  });
});

test('documented global and project files work without changing existing statuses; malformed hook containers are diagnosed', async t => {
  const { store, project } = await fixture(t);
  const guide = readFileSync(new URL('../docs/configuration.md', import.meta.url), 'utf8');
  const [global, local] = Array.from(guide.matchAll(/```json\r?\n([\s\S]*?)```/g), match => JSON.parse(match[1]));
  writeFileSync(settings(store).file, JSON.stringify(global));
  createProject(store, { key: 'DOC', name: 'Documentation' }, origin);
  const doc = projects(store).find(p => p.key === 'DOC')!;
  assert.deepEqual(settings(store, doc).config, global.defaults);
  assert.notDeepEqual(settings(store, project).config, global.defaults);
  const edit = settings(store, doc);
  saveSettings(store, edit, local);
  const ticket = createTask(store, 'DOC', { name: 'Verify', ready: true }, origin);
  const task = getTask(store, ticket.id);
  assert.equal(task.status, 'todo');
  assert.equal(task.properties.priority, 'low');
  assert.ok(claimNext(store, 'DOC', origin));
  for (const hooks of [{}, [null]]) {
    writeFileSync(edit.file, JSON.stringify({ ...local, hooks }));
    assert.throws(() => settings(store, doc), /config.json: .*hook/);
  }
});

test('status migration checks counts and references, preserves archive state and survives a pause between steps', async t => {
  const { store, project } = await fixture(t);
  const initial = settings(store, project);
  saveSettings(store, initial, { ...initial.config, statuses: [...initial.config.statuses, { id: 'qa', label: 'QA' }] });
  const edit = settings(store, project);
  const a = createTask(store, 'RX', { name: 'One', status: 'qa' }, origin);
  const b = createTask(store, 'RX', { name: 'Two', status: 'qa' }, origin);
  updateTask(store, b.id, 1, { archived: true }, origin);
  assert.throws(() => saveSettings(store, edit, initial.config), /Move tickets/);
  assert.throws(() => emptyStatus(store, edit, 'qa', 'done', 1, origin), /count changed/);
  assert.equal(getTask(store, a.id).status, 'qa');
  emptyStatus(store, edit, 'qa', 'done', 2, origin);
  assert.equal(getTask(store, a.id).status, 'done');
  assert.ok(getTask(store, b.id).archived_at);
  assert.equal(taskHistory(store, a.id).at(-1)?.type, 'places:task.status_changed');
  const resumed = settings(store, project);
  assert.throws(() => saveSettings(store, resumed, { ...initial.config, hooks: [{ when: { to: 'qa' } }] }), /unknown status/);
  assert.throws(() => saveSettings(store, resumed, { ...initial.config, workflow: { available: [], completed: [], working: 'qa' } }), /unknown workflow/);
  saveSettings(store, resumed, initial.config);
  assert.deepEqual(settings(store, project).config.statuses, initial.config.statuses);
});

test('configured task fields apply typed defaults, enforce constraints and keep unknown properties', async t => {
  const { store, project } = await fixture(t);
  const edit = settings(store, project);
  saveSettings(store, edit, { ...edit.config, fields: { tasks: {
    priority: { type: 'select', options: ['low','high'], default: 'high' }, points: { type: 'number', min: 0, required: true },
  } } });
  assert.throws(() => createTask(store, 'RX', { name: 'Bad' }, origin), /points is required/);
  const task = createTask(store, 'RX', { name: 'OK', properties: { points: 0, extra: { a: 1 } } }, origin);
  assert.deepEqual(getTask(store, task.id).properties, { points: 0, priority: 'high', extra: { a: 1 } });
  assert.throws(() => updateTask(store, task.id, 1, { properties: { points: -1 } }, origin), /range/);
  assert.throws(() => validateFields({ a: { type: 'multiselect', options: ['a','a'] } }), /options/);
  assert.throws(() => fieldValues({ a: { type: 'date' } }, { a: '2025-02-30' }), /date/);
  assert.throws(() => fieldValues({ a: { type: 'url' } }, { a: 'not a URL' }), /url/);
});
