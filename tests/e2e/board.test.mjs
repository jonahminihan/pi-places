import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { startPi } from './rex.mjs';
import { openStore } from '../../src/database.ts';
import { projects } from '../../src/projects.ts';
import { saveSettings, settings } from '../../src/settings.ts';
import { changeDependency } from '../../src/dependencies.ts';
import { createProject, createTask } from '../../src/core.ts';
import { addComment, getTask, listComments, taskHistory, updateTask } from '../../src/tickets.ts';

const agent = { actor: 'Other agent', source: 'test' };
async function launch(t, seed = () => {}) {
  const pi = startPi(t, { extension: resolve('.') });
  const see = text => pi.waitFor(text, frame => frame.includes(text));
  await see('◆ No project');
  const store = await openStore(pi.home);
  // Close this connection before Rex teardown removes the temporary directory.
  try {
    createProject(store, { key: 'RX', name: 'Board test' }, agent);
    seed(store);
  } finally { store.db.close(); }
  pi.send('/places');
  pi.key('enter');
  await see('RX · Board test');
  pi.key('enter');
  await see('[Board]');
  return { pi, see };
}

test('Kanban: create, cancel drag, reorder, drop into Todo, comment and archive/restore', async t => {
  const { pi, see } = await launch(t, store => createTask(store, 'RX', { name: 'Existing' }, agent));
  const store = await openStore(pi.home);
  try {
    pi.key('n');
    await see('New ticket');
    pi.send('Build UI');
    pi.key('tab');
    await see('Description · Markdown');
    pi.send('**First**');
    pi.key('enter');
    pi.send('Second');
    pi.key('tab', 'tab', 'right', 'ctrl+s');
    await see('Saved RX-2');
    assert.equal(getTask(store, 2).description, '**First**\nSecond');
    assert.equal(getTask(store, 2).ready, true);
    pi.key('space', 'right');
    await see('MOVING RX-2 → Todo');
    await see('DROP HERE');
    pi.key('escape');
    await pi.waitFor('canceled pickup', s => s.includes('Build UI') && !s.includes('MOVING'));
    assert.equal(getTask(store, 2).version, 1);
    pi.key('space', 'up', 'space');
    await see('Moved RX-2');
    assert.ok(getTask(store, 2).position < getTask(store, 1).position);
    pi.key('space', 'right', 'enter');
    await see('2/5 Todo');
    await pi.waitFor('drop completed', s => !s.includes('MOVING') && s.includes('Moved RX-2'));
    assert.equal(getTask(store, 2).status, 'todo');
    assert.deepEqual(taskHistory(store, 2).map(e => e.type), ['places:task.created', 'places:task.reordered', 'places:task.status_changed']);
    pi.key('enter');
    await see('Comments · 0');
    pi.key('c');
    await see('Comment on RX-2');
    pi.send('Working on it');
    pi.key('ctrl+s');
    await see('Comments · 1');
    assert.equal(listComments(store, 2)[0].body, 'Working on it');
    pi.key('escape', 'a', 'y');
    await see('Archived RX-2');
    pi.key('x');
    await see('Archive · 1 tickets');
    pi.key('a', 'y');
    await see('Restored RX-2');
    assert.equal(getTask(store, 2).archived_at, null);
  } finally { store.db.close(); }
});

test('Kanban: external comments refresh live; stale edits and stale drops are rejected', async t => {
  const { pi, see } = await launch(t, store => createTask(store, 'RX', { name: 'Original' }, agent));
  const store = await openStore(pi.home);
  try {
    pi.key('enter');
    await see('Comments · 0');
    addComment(store, 1, 'Progress from agent', agent);
    await see('Progress from agent');
    pi.key('e');
    await see('Edit RX-1');
    pi.send(' draft');
    updateTask(store, 1, 1, { name: 'Remote edit' }, agent);
    pi.key('ctrl+s');
    await see('Ticket changed');
    pi.key('n');
    await see('Original draft');
    pi.key('ctrl+s', 'y');
    await see('Remote edit');
    pi.key('escape', 'space', 'right');
    await see('MOVING RX-1');
    updateTask(store, 1, 2, { name: 'Newer edit' }, agent);
    pi.key('space');
    await see('Reload before retrying');
    await new Promise(resolve => setTimeout(resolve, 750)); // cross a data_version refresh
    assert.match(pi.screen(), /Reload before retrying/);
    assert.equal(getTask(store, 1).status, 'backlog');
    assert.equal(getTask(store, 1).name, 'Newer edit');
  } finally { store.db.close(); }
});

test('Kanban: narrow columns, generated choices, dependency warnings and filtering', async t => {
  const { pi, see } = await launch(t, store => {
    const edit = settings(store, projects(store)[0]);
    saveSettings(store, edit, { ...edit.config, fields: { tasks: {
      tier: { type: 'select', options: ['Low', 'High'], default: 'Low', label: 'Tier', showOnCard: true },
    } } });
    createTask(store, 'RX', { name: 'Build' }, agent);
    createTask(store, 'RX', { name: 'Plan', status: 'todo' }, agent);
    changeDependency(store, 1, 2, 'add', agent);
  });
  pi.resize(38, 23);
  await see('BLOCKED');
  await see('Tier: Low');
  pi.key('e', 'tab', 'tab', 'tab', 'tab', 'tab', 'tab', 'right', 'ctrl+s');
  await see('Tier: High');
  pi.key('enter');
  await see('Waiting on RX-2');
  pi.key('escape', 'f', 'tab', 'right', 'right', 'ctrl+s');
  await see('blocked');
  pi.key('right');
  await see('2/5 Todo');
  await see('Empty');
  pi.key('escape');
  await see('Plan');
});

test('Kanban: browse page two, search and reopen a completed ticket', async t => {
  const { pi, see } = await launch(t, store => {
    for (let i = 1; i <= 21; i++) createTask(store, 'RX', { name: `Finished ${i}`, status: 'done' }, agent);
  });
  pi.key('right', 'right', 'right', 'right');
  await see('20 of 21');
  pi.key('v');
  await see('Page 1/2');
  pi.key('right');
  await see('RX-1  Finished 1');
  pi.key('f');
  pi.send('Finished 21');
  pi.key('ctrl+s');
  await see('Page 1/1');
  pi.key('e', 'tab', 'tab', 'left', 'ctrl+s');
  await see('Saved RX-21');
  await see('4/5 Review');
  const store = await openStore(pi.home);
  try { assert.equal(getTask(store, 21).status, 'review'); } finally { store.db.close(); }
});
