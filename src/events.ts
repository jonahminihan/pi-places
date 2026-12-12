import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store } from './database.ts';

export type Snapshot = Record<string, unknown>;
export type PlacesEvent = {
  id: number; version: number; type: `places:${string}`; timestamp: number;
  runtimeId: string | null; sessionId: string | null; parentEventId: number | null;
  actor: string; source: string; project: { id: number; key: string };
  task: { id: number; key: string } | null;
  changes: { before: Snapshot | null; after: Snapshot | null; status?: { from: string; to: string } };
};
export type DeliveredEvent = PlacesEvent & { delivery: 'local' | 'remote' };

// In-process listeners can trigger another Places operation. Preserve causality
// across awaits, but never carry an event ID between databases.
const parent = new AsyncLocalStorage<{ home: string; id: number }>();
export function parentId(store: Store) {
  const context = parent.getStore();
  return context?.home === store.home ? context.id : undefined;
}

function snapshot(value: Snapshot | null) {
  if (!value) return null;
  if (typeof value.properties === 'string') value.properties = JSON.parse(value.properties);
  for (const key of ['ready', 'blocked']) if (typeof value[key] === 'number') value[key] = Boolean(value[key]);
  return value;
}

const eventQuery = `SELECT e.*, p.key AS project_key, t.number AS task_number
    FROM events e JOIN projects p ON p.id=e.projectid LEFT JOIN tasks t ON t.id=e.taskid`;

export function readEvents(store: Store, after: number, limit = 100): PlacesEvent[] {
  return store.db.prepare(`${eventQuery} WHERE e.id>? ORDER BY e.id LIMIT ?`).all(after, limit).map(decodeEvent);
}

export function recentTriggers(store: Store, projectId: number, type: string) {
  return store.db.prepare(`${eventQuery} WHERE e.projectid=? AND e.type=? ORDER BY e.id DESC LIMIT 100`)
    .all(projectId, type).map(decodeEvent);
}

function decodeEvent(row: Record<string, unknown>): PlacesEvent {
    const raw = JSON.parse(String(row.changes));
    const before = snapshot(raw.before), after = snapshot(raw.after);
    const changes: PlacesEvent['changes'] = { before, after };
    if (row.type === 'places:task.status_changed') changes.status = { from: String(before?.status), to: String(after?.status) };
    return {
      id: Number(row.id), version: Number(row.schema_version), type: String(row.type) as PlacesEvent['type'],
      timestamp: Number(row.created_at), actor: String(row.actor), source: String(row.source),
      runtimeId: row.runtime_id === null ? null : String(row.runtime_id), sessionId: row.session_id === null ? null : String(row.session_id),
      parentEventId: row.parent_event_id === null ? null : Number(row.parent_event_id),
      project: { id: Number(row.projectid), key: String(row.project_key) },
      task: row.taskid === null ? null : { id: Number(row.taskid), key: `${row.project_key}-${row.task_number}` }, changes,
    };
}

export function latestEvent(store: Store) {
  return Number(store.db.prepare('SELECT coalesce(max(id),0) AS id FROM events').get()?.id);
}

// A single cursor covers local and remote writes. Only read on a separate,
// committed connection. An event can be emitted once per live runtime, not once
// per open connection. A listener failure must not replay prior side effects.
export function eventCursor(store: Store, emit: (event: DeliveredEvent) => void, start = latestEvent(store)) {
  let cursor = start;
  let reading = false;
  return () => {
    if (reading || store.db.isTransaction) return;
    reading = true;
    try {
      for (const event of readEvents(store, cursor)) {
        cursor = event.id;
        const delivery = event.runtimeId && event.runtimeId === store.runtimeId ? 'local' : 'remote';
        parent.run({ home: store.home, id: event.id }, () => emit({ ...event, delivery }));
      }
    } finally { reading = false; }
  };
}
