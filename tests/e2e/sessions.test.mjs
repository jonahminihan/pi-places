import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createProject } from '../../src/core.ts';
import { openStore } from '../../src/database.ts';
import { startPi } from './rex.mjs';

function fixture(root, name) {
  const manager = SessionManager.create(root, join(root, 'sessions'));
  // Pi only flushes a session to disk once a conversation exists. Append a
  // fixture locally through the storage API, not through Pi's prompt handler.
  manager.appendMessage({ role: 'user', content: `Fixture ${name}`, timestamp: Date.now() });
  const path = join(root, 'sessions', `${name}.jsonl`);
  renameSync(manager.getSessionFile(), path);
  return path;
}
function selections(file) {
  return SessionManager.open(file).getBranch().filter(e => e.type === 'custom' && e.customType === 'places:selection').map(e => e.data);
}
function command(pi, text) { pi.send(text); pi.key('enter'); }
function footer(pi, fixture, name, old = '') {
  return pi.waitFor(`${fixture} footer: ${name}`, frame => frame.includes(`fixture:${fixture}:`) &&
    frame.includes(`◆ ${name}`) && !frame.includes('[Board]') && !frame.includes('[Projects]') && (!old || !frame.includes(old)));
}
async function choose(pi, key, name, index) {
  command(pi, '/places projects');
  await pi.waitFor('project picker', s => s.includes('[Projects]') && s.includes(`${key} · ${name}`));
  pi.key('up', 'up', ...Array(index).fill('down'), 'enter');
  await pi.waitFor(`board for ${name}`, s => s.includes('[Board]') && s.includes(`PLACES  /  ${name}`));
  pi.key('escape');
}

test('persisted Pi selection follows the branch, reload, session switch and restart without leaking to another Pi', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'places-resume-'));
  const sharedHome = join(workspace, 'places');
  const options = { workspace, sharedHome, extension: resolve('.'), probe: resolve('tests/e2e/session-probe.ts') };
  const store = await openStore(sharedHome);
  try {
    const actor = { actor: 'seed', source: 'test' };
    createProject(store, { key: 'AA', name: 'Alpha' }, actor);
    createProject(store, { key: 'BB', name: 'Beta' }, actor);
    createProject(store, { key: 'CC', name: 'Context', directory: workspace }, actor);
    const first = fixture(workspace, 'first'), other = fixture(workspace, 'other');
    const alternate = fixture(workspace, 'alternate');
    const a = startPi(t, { ...options, sessionFile: first });
    const b = startPi(t, { ...options, sessionFile: other });
    await Promise.all([footer(a, 'first', 'Context'), footer(b, 'other', 'Context')]);
    await choose(a, 'AA', 'Alpha', 0);
    await choose(b, 'BB', 'Beta', 1);
    const before = await footer(a, 'first', 'Alpha');
    await footer(b, 'other', 'Beta');
    assert.deepEqual(selections(first), [1]);
    assert.deepEqual(selections(other), [2]);
    const old = before.match(/fixture:first:[a-f0-9]{8}/)[0];
    command(a, '/reload');
    await footer(a, 'first', 'Alpha', old);
    await choose(a, 'BB', 'Beta', 1);
    await footer(a, 'first', 'Beta');
    command(a, '/fixture-branch 0');
    await footer(a, 'first', 'Alpha');
    command(a, '/fixture-branch 1');
    await footer(a, 'first', 'Beta');
    command(a, '/fixture-switch alternate');
    await footer(a, 'alternate', 'Context');
    await choose(a, 'AA', 'Alpha', 0);
    await footer(a, 'alternate', 'Alpha');
    command(a, '/fixture-switch first');
    await footer(a, 'first', 'Beta');
    command(a, '/places projects');
    await a.waitFor('projects before clearing override', s => s.includes('[Projects]'));
    a.key('u');
    await a.waitFor('directory board', s => s.includes('PLACES  /  Context') && s.includes('[Board]'));
    a.key('escape');
    await footer(a, 'first', 'Context');
    assert.deepEqual(selections(first), [1, 2, null]);
    assert.deepEqual(selections(alternate), [1]);
    a.stop();
    const resumed = startPi(t, { ...options, sessionFile: alternate });
    await footer(resumed, 'alternate', 'Alpha');
    command(resumed, '/fixture-switch first');
    await footer(resumed, 'first', 'Context');
    await footer(b, 'other', 'Beta');
    assert.deepEqual(selections(other), [2]);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE type='places:project.selected'").get().n, 0);
  } finally {
    store.db.close();
    t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 8 }));
  }
});
