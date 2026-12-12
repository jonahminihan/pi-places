import { parentId } from './events.ts';
import { enqueueMatches } from './rules.ts';
import { fieldValues } from './fields.ts';
import { projectConfig, projectDefaults, directory } from './config.ts';
import { type Store, transaction } from './database.ts';

export interface Origin {
  actor: string;
  source: string;
  sessionId?: string;
  parentEventId?: number;
}

export function recordEvent(store: Store, origin: Origin, projectId: number, taskId: number | null,
  type: `places:${string}`, before: object | null, after: object | null) {
  if (!store.db.isTransaction) throw new Error('Events require a transaction');
  const inserted = store.db.prepare(`INSERT INTO events
    (type, projectid, taskid, actor, source, session_id, parent_event_id, changes, created_at, runtime_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(type, projectId, taskId, origin.actor, origin.source,
      origin.sessionId ?? null, origin.parentEventId ?? parentId(store) ?? null,
      JSON.stringify({ before, after }), Date.now(), store.runtimeId ?? null);
  enqueueMatches(store, Number(inserted.lastInsertRowid), projectId, type);
}

interface Details {
  name: string;
  description?: string;
  properties?: Record<string, unknown>;
}

export function createProject(store: Store, input: Details & { key: string; directory?: string }, origin: Origin) {
  const { db, home } = store;
  const key = input.key.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]*$/.test(key)) throw new Error('Use a project key like PL or WEB');
  if (!input.name.trim()) throw new Error('A project name is required');
  const initial = projectDefaults(home);
  // Retain the snapshot so the file can be recovered after an interrupted first write.
  const project = transaction(db, () => {
    const now = Date.now();
    const row = db.prepare(`INSERT INTO projects
      (key, name, description, directory, properties, initial_config, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, key, name, description, directory, properties`)
      .get(key, input.name.trim(), input.description ?? '', directory(input.directory),
        JSON.stringify(fieldValues(JSON.parse(initial).fields?.projects, input.properties)), initial, now, now)!;
    recordEvent(store, origin, Number(row.id), null, 'places:project.created', null, row);
    return { id: Number(row.id), key, name: String(row.name) };
  });
  try {
    projectConfig(home, project.id, initial);
  } catch (error) {
    throw new Error(`Project ${key} saved but configuration could not be initialized: ${error}`);
  }
  return project;
}

export function findProject(store: Store, key: string) {
  const row = store.db.prepare('SELECT id, key, initial_config FROM projects WHERE key=? AND archived_at IS NULL').get(key);
  if (!row) throw new Error(`No active project with key ${key}`);
  return { id: Number(row.id), key: String(row.key), initial: String(row.initial_config) };
}

export function createTask(store: Store, key: string, input: Details & { ready?: boolean; status?: string }, origin: Origin) {
  if (!input.name.trim()) throw new Error('A ticket name is required');
  const project = findProject(store, key);
  const { db } = store;
  return transaction(db, () => {
    const config = projectConfig(store.home, project.id, project.initial);
    const status = input.status ?? config.initialStatus;
    if (!config.statuses.some(s => s.id === status)) throw new Error(`Unknown status: ${status}`);
    const counter = db.prepare(`UPDATE projects SET next_number=next_number+1
      WHERE id=? AND archived_at IS NULL RETURNING next_number-1 AS number`).get(project.id);
    if (!counter) throw new Error('Project no longer active');
    const now = Date.now();
    const task = db.prepare(`INSERT INTO tasks
      (projectid, number, name, description, properties, ready, status, status_entered_at, created_at, updated_at, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT coalesce(max(position),0)+1024 FROM tasks
        WHERE projectid=? AND status=? AND archived_at IS NULL)) RETURNING *`)
      .get(project.id, counter.number, input.name.trim(), input.description ?? '', JSON.stringify(fieldValues(config.fields?.tasks, input.properties)),
        input.ready ? 1 : 0, status, now, now, now, project.id, status)!;
    recordEvent(store, origin, project.id, Number(task.id), 'places:task.created', null, task);
    return { id: Number(task.id), key: `${project.key}-${task.number}`, name: String(task.name), status };
  });
}

export function listProjects({ db }: Store) {
  return db.prepare('SELECT key, name FROM projects WHERE archived_at IS NULL ORDER BY name').all();
}

export function listTasks(store: Store, key: string) {
  const project = findProject(store, key);
  return store.db.prepare(`SELECT number, name, status FROM tasks WHERE projectid=? AND archived_at IS NULL
    ORDER BY number DESC LIMIT 20`).all(project.id).map(t => ({ key: `${project.key}-${t.number}`, name: String(t.name), status: String(t.status) }));
}
