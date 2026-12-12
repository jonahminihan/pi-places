import { fieldValues } from './fields.ts';
import { projectConfig, type WorkflowConfig } from './config.ts';
import { type Origin, recordEvent } from './core.ts';
import { type Store, transaction } from './database.ts';

export interface Ticket {
  id: number; projectid: number; number: number; key: string;
  name: string; description: string; properties: Record<string, unknown>;
  ready: boolean; blocked: boolean; blocked_reason: string | null;
  status: string; position: number; version: number;
  status_entered_at: number; created_at: number; updated_at: number; archived_at: number | null;
}

export function getTask({ db }: Store, id: number): Ticket {
  const row = db.prepare(`SELECT t.*, p.key || '-' || t.number AS key FROM tasks t
    JOIN projects p ON p.id=t.projectid WHERE t.id=? AND p.archived_at IS NULL`).get(id);
  if (!row) throw new Error(`Ticket ${id} not found`);
  return { ...row, properties: JSON.parse(String(row.properties)), ready: !!row.ready, blocked: !!row.blocked } as Ticket;
}

export function activeTask(store: Store, id: number) {
  const task = getTask(store, id);
  if (task.archived_at !== null) throw new Error(`${task.key} is archived`);
  return task;
}

export function configFor(store: Store, task: Ticket) {
  const row = store.db.prepare('SELECT initial_config FROM projects WHERE id=?').get(task.projectid)!;
  return projectConfig(store.home, task.projectid, String(row.initial_config));
}

export class VersionConflict extends Error {
  current: Ticket;
  constructor(current: Ticket) {
    super(`${current.key} changed (version ${current.version}). Reload before retrying.`);
    this.current = current;
  }
}

export function taskHistory({ db }: Store, id: number) {
  return db.prepare('SELECT * FROM events WHERE taskid=? ORDER BY id').all(id)
    .map(row => ({ ...row, type: String(row.type), actor: String(row.actor), source: String(row.source),
      session_id: row.session_id, created_at: Number(row.created_at), changes: JSON.parse(String(row.changes)) }));
}

export function listComments({ db }: Store, id: number) {
  return db.prepare('SELECT * FROM comments WHERE taskid=? ORDER BY id').all(id);
}

function insertComment(store: Store, task: Ticket, body: string, origin: Origin) {
  if (!body.trim()) throw new Error('Comment cannot be empty');
  const row = store.db.prepare(`INSERT INTO comments(taskid, author, body, created_at)
    VALUES (?, ?, ?, ?) RETURNING *`).get(task.id, origin.actor, body, Date.now())!;
  recordEvent(store, origin, task.projectid, task.id, 'places:comment.created', null, row);
  return row;
}

export function addComment(store: Store, id: number, body: string, origin: Origin) {
  return transaction(store.db, () => insertComment(store, activeTask(store, id), body, origin));
}

// A stable anchor is safer than a numeric index when the board changes during a drag.
// Null means append. Rebalance only if no integer remains in the requested gap.
function insertionPosition(store: Store, task: Ticket, status: string, beforeId: number | null) {
  const { db } = store;
  const rows = db.prepare(`SELECT id, position FROM tasks WHERE projectid=? AND status=?
    AND archived_at IS NULL ORDER BY position, id`).all(task.projectid, status);
  const previous = rows.findIndex(r => r.id === task.id);
  if (previous !== -1) rows.splice(previous, 1);
  const index = beforeId === null ? rows.length : rows.findIndex(r => r.id === beforeId);
  if (index < 0) throw new Error('Drop target is no longer in this column');
  if (index === previous) return task.position;
  const left = Number(rows[index - 1]?.position ?? 0);
  const right = Number(rows[index]?.position ?? (left + 2048));
  if (right - left > 1 && Number.isSafeInteger(right)) return left + Math.floor((right - left) / 2);
  const set = db.prepare('UPDATE tasks SET position=? WHERE id=?');
  rows.forEach((row, i) => set.run((i + 1) * 1024, row.id));
  return index * 1024 + 512;
}

export interface TaskPatch {
  name?: string;
  description?: string;
  properties?: Record<string, unknown>;
  ready?: boolean;
  blockedReason?: string | null; // null explicitly clears a block
  status?: string;
  beforeId?: number | null;
  archived?: boolean;
}

export function updateTask(store: Store, id: number, version: number, patch: TaskPatch, origin: Origin) {
  return transaction(store.db, () => applyPatch(store, id, version, patch, origin));
}

// A bulk move uses the same event/claim logic and preserves archived tickets.
export function migrateStatus(store: Store, projectId: number, config: WorkflowConfig, from: string, to: string,
  count: number, origin: Origin) {
  if (!store.db.isTransaction) throw new Error('Status migration requires a transaction');
  const rows = store.db.prepare('SELECT id, version FROM tasks WHERE projectid=? AND status=? ORDER BY position, id').all(projectId, from);
  if (rows.length !== count) throw new Error('Ticket count changed. Refresh and review again.');
  let position = Number(store.db.prepare('SELECT coalesce(max(position), 0) AS last FROM tasks WHERE projectid=? AND status=?').get(projectId, to)?.last);
  for (const row of rows) {
    position += 1024;
    applyPatch(store, Number(row.id), Number(row.version), { status: to }, origin, { config, position });
  }
}

function applyPatch(store: Store, id: number, version: number, patch: TaskPatch, origin: Origin,
  migration?: { config: WorkflowConfig; position: number }) {
    const { db } = store;
    const old = getTask(store, id);
    const config = migration?.config ?? (patch.status !== undefined || patch.beforeId !== undefined || patch.properties !== undefined ? configFor(store, old) : null);
    if (old.version !== version) throw new VersionConflict(old);
    if (!migration && old.archived_at !== null && patch.archived !== false) throw new Error(`${old.key} is archived`);
    const now = Date.now();
    const name = patch.name?.trim() ?? old.name;
    if (!name) throw new Error('A ticket name is required');
    const reason = patch.blockedReason === undefined ? old.blocked_reason : patch.blockedReason?.trim() ?? null;
    if (reason === '') throw new Error('A block reason is required');
    const status = patch.status ?? old.status;
    const moved = status !== old.status;
    if (moved && !config?.statuses.some(s => s.id === status)) throw new Error(`Unknown status: ${status}`);
    if (patch.beforeId !== undefined && config?.workflow?.completed?.includes(status)) {
      throw new Error('Completed columns are ordered by completion time');
    }
    const position = migration?.position ?? (moved || patch.beforeId !== undefined || old.archived_at !== null
      ? insertionPosition(store, old, status, patch.beforeId ?? null) : old.position);
    const ready = patch.ready ?? old.ready;
    const description = patch.description ?? old.description;
    const properties = JSON.stringify(patch.properties ? fieldValues(config?.fields?.tasks, patch.properties) : old.properties);
    const archived = migration ? old.archived_at : patch.archived ? now : null;
    const events: `places:task.${string}`[] = [];
    if (name !== old.name || description !== old.description || properties !== JSON.stringify(old.properties)) events.push('places:task.updated');
    if (ready !== old.ready) events.push('places:task.ready_changed');
    if (reason !== old.blocked_reason) events.push(reason === null ? 'places:task.unblocked' : 'places:task.blocked');
    if (moved) events.push('places:task.status_changed');
    else if (patch.beforeId !== undefined && position !== old.position) events.push('places:task.reordered');
    if (archived !== old.archived_at) events.push(archived === null ? 'places:task.restored' : 'places:task.archived');
    if (!events.length) return old;
    db.prepare(`UPDATE tasks SET name=?, description=?, properties=?, ready=?, blocked=?, blocked_reason=?,
      status=?, status_entered_at=?, position=?, archived_at=?, updated_at=?, version=version+1 WHERE id=?`)
      .run(name, description, properties, Number(ready), Number(reason !== null), reason, status,
        moved ? now : old.status_entered_at, position, archived, now, id);
    const task = getTask(store, id);
    for (const type of events) recordEvent(store, origin, task.projectid, id, type, old, task);
    if (reason && reason !== old.blocked_reason) insertComment(store, task, `Blocked: ${reason}`, origin);
    if (archived !== null || reason !== null || (moved && config?.workflow?.completed?.includes(status))) {
      const claim = db.prepare('DELETE FROM claims WHERE taskid=? RETURNING owner, session_id, expires_at').get(id);
      if (claim) recordEvent(store, origin, task.projectid, id, 'places:claim.released', claim, null);
    }
    return task;
}
