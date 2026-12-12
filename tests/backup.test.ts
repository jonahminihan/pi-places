import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBackup, restoreBackup } from '../src/backup.ts';
import { claimNext, currentClaim } from '../src/claims.ts';
import { createProject, createTask } from '../src/core.ts';
import { openStore } from '../src/database.ts';
import { jobHistory, reserveNotification, startNotification } from '../src/jobs.ts';
import { projects } from '../src/projects.ts';
import { parseRule, setTrust, trusted } from '../src/rules.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { addComment, getTask, listComments } from '../src/tickets.ts';

const origin = { actor: 'user', source: 'ui', sessionId: 'fixture' };
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'places-backup-'));
  const home = join(root, 'source');
  const store = await openStore(home, 'original');
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  createProject(store, { name: 'Test', key: 'PL' }, origin);
  return { root, home, store };
}

test('CLI backs up an open WAL database and restores a new home without replaying work or copying trust', async t => {
  const { root, home, store } = await fixture(t);
  const cli = (...args: string[]) => execFileSync(process.execPath, [resolve('src/backup.ts'), ...args], {
    env: { ...process.env, PLACES_HOME: home }, encoding: 'utf8', timeout: 15000,
  }).trim();
  const hook = { id: 'demo', enabled: true, event: 'places:task.created', action: { type: 'notify' } };
  const prompt = { ...hook, id: 'ask', action: { type: 'prompt', text: 'Read {{ticket}}' } };
  const edit = settings(store, projects(store)[0]);
  saveSettings(store, edit, { ...edit.config, hooks: [hook, prompt] });
  setTrust(store, 1, parseRule(prompt)!, true);
  const global = settings(store);
  saveSettings(store, global, global.config, true);
  const task = createTask(store, 'PL', { name: 'Saved', ready: true, status: 'todo' }, origin);
  addComment(store, task.id, 'Before backup', origin);
  const claim = claimNext(store, 'PL', origin)!;
  startNotification(store, reserveNotification(store)!);
  writeFileSync(join(home, 'prompts', 'demo.md'), 'Check ticket');
  writeFileSync(join(home, 'hooks', 'demo.txt'), 'local hook');
  assert.ok(existsSync(join(home, 'places.db-wal')));
  const backup = cli('create');
  assert.ok(backup.startsWith(join(home, 'backups')));
  assert.equal(existsSync(join(backup, 'backups')), false);
  addComment(store, task.id, 'After backup', origin);
  const dest = join(root, 'restored');
  assert.equal(cli('restore', backup, dest), dest);
  const restored = await openStore(dest, 'restored');
  try {
    assert.equal(getTask(restored, task.id).key, 'PL-1');
    assert.deepEqual(listComments(restored, task.id).map(c => c.body), ['Before backup']);
    assert.equal(readFileSync(join(dest, 'prompts', 'demo.md'), 'utf8'), 'Check ticket');
    assert.equal(readFileSync(join(dest, 'hooks', 'demo.txt'), 'utf8'), 'local hook');
    assert.deepEqual(settings(restored, projects(restored)[0]).config.hooks, [hook, prompt]);
    assert.equal(settings(restored).root.automation.enabled, false);
    assert.equal(trusted(restored, 1, parseRule(prompt)!), false);
    assert.equal(currentClaim(restored, task.id), undefined);
    assert.deepEqual(jobHistory(restored, 1).map(j => j.state).sort(), ['ambiguous', 'canceled']);
    assert.equal(reserveNotification(restored), undefined);
    const events = restored.db.prepare("SELECT changes FROM events WHERE source='restore'").all();
    assert.equal(events.length, 3);
    assert.ok(!JSON.stringify(events).includes(claim.token));
    assert.equal(createTask(restored, 'PL', { name: 'Next' }, origin).key, 'PL-2');
    assert.equal(listComments(store, task.id).length, 2);
    assert.ok(currentClaim(store, task.id));
    assert.equal(settings(store).root.automation.enabled, true);
    assert.equal(trusted(store, 1, parseRule(prompt)!), true);
  } finally { restored.db.close(); }
});

test('restore rejects existing homes, nested targets and damaged content', async t => {
  const { root, home, store } = await fixture(t);
  const snapshot = await createBackup(home);
  const target = join(root, 'fresh');
  await assert.rejects(restoreBackup(snapshot, home), /EEXIST/);
  await assert.rejects(restoreBackup(snapshot, join(snapshot, 'nested')), /outside/);
  appendFileSync(join(snapshot, 'projects', '1', 'config.json'), ' ');
  await assert.rejects(restoreBackup(snapshot, target), /checksum/);
  assert.equal(existsSync(target), false);
  const second = await createBackup(home);
  appendFileSync(join(second, 'snapshot.sqlite'), 'corrupt');
  await assert.rejects(restoreBackup(second, target), /checksum/);
  assert.equal(existsSync(target), false);
  assert.equal(projects(store)[0].key, 'PL');
});

test('a concurrent commit invalidates a multi-file backup instead of publishing a mixed snapshot', async t => {
  const { home, store } = await fixture(t);
  const pending = createBackup(home);
  createTask(store, 'PL', { name: 'Concurrent edit' }, origin);
  await assert.rejects(pending, /changed during backup/);
  assert.equal(getTask(store, 1).name, 'Concurrent edit');
  assert.ok(existsSync(join(await createBackup(home), 'manifest.json')));
});
