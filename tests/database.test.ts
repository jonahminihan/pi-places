import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createProject, createTask, listTasks } from '../src/core.ts';
import { openStore } from '../src/database.ts';

const origin = { actor: 'tester', source: 'test' };
function sandbox(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'places-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  return home;
}

test('startup preserves config and applies connection settings on every open', async t => {
  const home = sandbox(t);
  const file = join(home, 'config.json');
  for (let i = 0; i < 2; i++) {
    const { db } = await openStore(home);
    try {
      for (const [name, value] of Object.entries({ journal_mode: 'wal', busy_timeout: 5000, synchronous: 1, foreign_keys: 1 })) {
        assert.equal(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0], value);
      }
      if (!i) writeFileSync(file, '{"user":true}');
      assert.equal(readFileSync(file, 'utf8'), '{"user":true}');
      for (const dir of ['projects', 'hooks', 'prompts', 'logs', 'backups']) assert.ok(existsSync(join(home, dir)));
    } finally { db.close(); }
  }
});

test('independent project numbering, custom statuses, defaults and history', async t => {
  const store = await openStore(sandbox(t));
  const { home, db } = store;
  try {
    const p = createProject(store, { key: 'pl', name: 'Places' }, origin);
    assert.equal(p.key, 'PL');
    assert.throws(() => createProject(store, { key: 'PL', name: 'other' }, origin), /UNIQUE/);
    createProject(store, { key: 'WEB', name: 'Site', directory: home }, origin);
    const config = join(home, 'projects', String(p.id), 'config.json');
    const data = JSON.parse(readFileSync(config, 'utf8'));
    assert.deepEqual(data.statuses.map((s: {id: string}) => s.id), ['backlog','todo','inprogress','review','done']);
    data.initialStatus = 'review';
    writeFileSync(config, JSON.stringify(data));
    const task = createTask(store, 'pl', { name: 'Check', properties: { priority: 1 } }, origin);
    assert.equal(task.key, 'PL-1');
    assert.equal(task.status, 'review');
    assert.throws(() => createTask(store, 'PL', { name: 'Bad', status: 'typo' }, origin), /Unknown status/);
    const row = db.prepare('SELECT * FROM tasks').get()!;
    assert.deepEqual([row.ready, row.blocked, row.version, row.properties], [0, 0, 1, '{"priority":1}']);
    db.prepare('UPDATE tasks SET archived_at=? WHERE id=?').run(Date.now(), task.id);
    assert.equal(createTask(store, 'PL', { name: 'Next' }, origin).key, 'PL-2');
    assert.equal(listTasks(store, 'PL').length, 1);
    assert.equal(createTask(store, 'WEB', { name: 'Home' }, origin).key, 'WEB-1');
    assert.equal(listTasks(store, 'WEB')[0].status, 'backlog');
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()?.n, 5);
  } finally { db.close(); }
});

test('a failed event rolls back the ticket and counter', async t => {
  const store = await openStore(sandbox(t));
  const { db } = store;
  try {
    createProject(store, { key: 'PL', name: 'Places' }, origin);
    assert.throws(() => createTask(store, 'PL', { name: 'Invalid' }, { ...origin, parentEventId: 999 }), /FOREIGN KEY/);
    assert.deepEqual(listTasks(store, 'PL'), []);
    assert.equal(createTask(store, 'PL', { name: 'Valid' }, origin).key, 'PL-1');
  } finally { db.close(); }
});

test('failed DDL rolls back and a newer schema is never downgraded', async t => {
  const home = sandbox(t);
  const db = new DatabaseSync(join(home, 'places.db'));
  try {
    db.exec('CREATE TABLE tasks(id INTEGER)');
    await assert.rejects(openStore(home), /already exists/);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='projects'").get(), undefined);
    db.exec('DROP TABLE tasks; PRAGMA user_version=99');
    await assert.rejects(openStore(home), /Unsupported Places schema/);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 99);
    db.exec('PRAGMA user_version=0');
  } finally { db.close(); }
  (await openStore(home)).db.close();
});

test('four processes initialize one empty home and create 100 unique tickets', { timeout: 20000 }, async t => {
  const home = sandbox(t);
  const writers = Array.from({ length: 4 }, () => fork(new URL('./writer.ts', import.meta.url), [home]));
  try {
    const exits = writers.map(child => once(child, 'exit'));
    await Promise.all(writers.map(child => once(child, 'message', { signal: AbortSignal.timeout(8000) })));
    for (const child of writers) child.send('start');
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0);
  } finally {
    for (const child of writers) if (child.exitCode === null) child.kill();
  }
  const { db } = await openStore(home);
  try {
    const rows = db.prepare('SELECT number, position FROM tasks ORDER BY number').all();
    assert.equal(rows.length, 100);
    rows.forEach((row, i) => assert.deepEqual([row.number, row.position], [i + 1, (i + 1) * 1024]));
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()?.n, 101);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { db.close(); }
});
