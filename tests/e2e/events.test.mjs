import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createProject, createTask } from '../../src/core.ts';
import { openStore } from '../../src/database.ts';
import { projects } from '../../src/projects.ts';
import { saveSettings, settings } from '../../src/settings.ts';
import { startPi } from './rex.mjs';

test('three real Pi sessions observe one move each, one runtime handles the durable notification', async t => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'places-shared-'));
  const store = await openStore(sharedHome);
  const origin = { actor: 'seed', source: 'test' };
  try {
    createProject(store, { key: 'RX', name: 'Shared' }, origin);
    const edit = settings(store, projects(store)[0]);
    saveSettings(store, edit, { ...edit.config, hooks: [{ id: 'to-todo', enabled: true, event: 'places:task.status_changed',
      when: { to: 'todo' }, action: { type: 'notify' } }] });
    const global = settings(store);
    saveSettings(store, global, global.config, true);
    createTask(store, 'RX', { name: 'Shared task' }, origin);
    const instances = Array.from({ length: 3 }, () => startPi(t, {
      extension: resolve('.'), probe: resolve('tests/e2e/event-probe.ts'), sharedHome,
    }));
    await Promise.all(instances.map(pi => pi.waitFor('bridge ready', frame => frame.includes('m:0/none h:0/none c:0') && frame.includes('◆ No project'))));
    const [first] = instances;
    first.send('/places');
    first.key('enter');
    await first.waitFor('project list', frame => frame.includes('RX · Shared'));
    first.key('enter');
    await first.waitFor('board', frame => frame.includes('Shared task'));
    first.key('space', 'right', 'space', 'escape');
    const frames = await Promise.all(instances.map((pi, i) => pi.waitFor('one move and one outcome',
      frame => frame.includes(`m:1/${i === 0 ? 'local' : 'remote'} h:1/`) && frame.includes(' c:0'))));
    assert.equal(frames.filter(s => s.includes('h:1/local')).length, 1);
    const rows = store.db.prepare('SELECT state,attempts FROM hook_runs').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'completed');
    assert.equal(rows[0].attempts, 1);
  } finally {
    store.db.close();
    t.after(() => rmSync(sharedHome, { recursive: true, force: true, maxRetries: 8 }));
  }
});
