import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeHome, placesHome } from './config.ts';

const migrations = [`
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK(length(trim(name)) > 0),
    description TEXT NOT NULL DEFAULT '', directory TEXT,
    properties TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(properties) AND json_type(properties)='object'),
    initial_config TEXT NOT NULL CHECK(json_valid(initial_config)),
    next_number INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
  ) STRICT;
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    projectid INTEGER NOT NULL REFERENCES projects(id), number INTEGER NOT NULL,
    name TEXT NOT NULL CHECK(length(trim(name)) > 0), description TEXT NOT NULL DEFAULT '',
    ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)),
    blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1)), blocked_reason TEXT,
    status TEXT NOT NULL, status_entered_at INTEGER NOT NULL, position INTEGER NOT NULL,
    properties TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(properties) AND json_type(properties)='object'),
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER,
    UNIQUE(projectid, number)
  ) STRICT;
  CREATE INDEX board ON tasks(projectid, status, position, id) WHERE archived_at IS NULL;
  CREATE INDEX recent ON tasks(projectid, status, status_entered_at DESC, id DESC) WHERE archived_at IS NULL;
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, schema_version INTEGER NOT NULL DEFAULT 1,
    type TEXT NOT NULL, projectid INTEGER NOT NULL REFERENCES projects(id), taskid INTEGER REFERENCES tasks(id),
    actor TEXT NOT NULL, source TEXT NOT NULL, session_id TEXT, parent_event_id INTEGER REFERENCES events(id),
    changes TEXT NOT NULL CHECK(json_valid(changes)), created_at INTEGER NOT NULL
  ) STRICT;
`, `
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY, taskid INTEGER NOT NULL REFERENCES tasks(id),
    author TEXT NOT NULL, body TEXT NOT NULL CHECK(length(trim(body)) > 0), created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX comment_thread ON comments(taskid, id);
  CREATE TABLE dependencies (
    taskid INTEGER NOT NULL REFERENCES tasks(id), requires_id INTEGER NOT NULL REFERENCES tasks(id),
    PRIMARY KEY(taskid, requires_id), CHECK(taskid <> requires_id)
  ) STRICT;
  CREATE INDEX dependents ON dependencies(requires_id, taskid);
  CREATE TABLE claims (
    taskid INTEGER PRIMARY KEY REFERENCES tasks(id), token TEXT NOT NULL UNIQUE,
    owner TEXT NOT NULL, session_id TEXT, claimed_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX claim_expiry ON claims(expires_at);
  CREATE INDEX task_history ON events(taskid, id);
`, `
  ALTER TABLE projects ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
`, `
  ALTER TABLE events ADD COLUMN runtime_id TEXT;
  CREATE TABLE hook_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id), hook_id TEXT NOT NULL,
    signature TEXT NOT NULL, action TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
      ('pending','leased','running','completed','failed','ambiguous','canceled')),
    attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_token TEXT, lease_until INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, outcome TEXT,
    UNIQUE(event_id, hook_id)
  ) STRICT;
  CREATE INDEX hook_queue ON hook_runs(state, id);
  CREATE INDEX hook_expiry ON hook_runs(lease_until) WHERE lease_until IS NOT NULL;
`, `
  ALTER TABLE hook_runs ADD COLUMN available_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE hook_runs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE hook_trust (
    projectid INTEGER NOT NULL REFERENCES projects(id), hook_id TEXT NOT NULL,
    signature TEXT NOT NULL, approved_at INTEGER NOT NULL, PRIMARY KEY(projectid, hook_id)
  ) STRICT;
`];

export type Store = { db: DatabaseSync; home: string; runtimeId?: string };

// Only synchronous database operations belong inside the write lock.
export function transaction<T>(db: DatabaseSync, write: () => T): T {
  // Composite edits (e.g. ticket + dependency links) reuse the same services.
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT places_write' : 'BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec(nested ? 'RELEASE places_write' : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO places_write; RELEASE places_write' : 'ROLLBACK');
    throw error;
  }
}

export async function openStore(home = placesHome(), runtimeId?: string): Promise<Store> {
  initializeHome(home);
  const db = new DatabaseSync(join(home, 'places.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    // Simultaneous journal upgrades can return BUSY without invoking SQLite's busy handler.
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const mode = db.prepare('PRAGMA journal_mode=WAL').get();
        if (mode?.journal_mode !== 'wal') throw new Error('Places requires WAL on a local filesystem');
        break;
      } catch (error) {
        if ((error as {errcode?: number}).errcode !== 5 || Date.now() >= deadline) throw error;
        await delay(30);
      }
    }
    db.exec('PRAGMA synchronous=NORMAL');
    const version = () => Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version() !== migrations.length) {
      transaction(db, () => {
        const current = version(); // Recheck after acquiring the writer lock.
        if (current < 0 || current > migrations.length) throw new Error(`Unsupported Places schema ${current}`);
        for (let i = current; i < migrations.length; i++) {
          db.exec(migrations[i]);
          db.exec(`PRAGMA user_version=${i + 1}`);
        }
      });
    }
    return { db, home, runtimeId };
  } catch (error) {
    db.close();
    throw error;
  }
}
