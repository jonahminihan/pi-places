import { randomUUID } from 'node:crypto';
import { projectConfig } from './config.ts';
import { findProject, type Origin, recordEvent } from './core.ts';
import { type Store, transaction } from './database.ts';
import { unresolved } from './dependencies.ts';
import { getTask } from './tickets.ts';

const defaultLease = 15 * 60_000;
function expiry(now: number, duration: number) {
  if (!Number.isSafeInteger(now + duration) || duration <= 0) throw new Error('Invalid lease duration');
  return now + duration;
}

// Tokens fence old workers even if a later claimant has the same actor/session.
// Never include tokens in public snapshots or the event log.
const publicFields = 'taskid, owner, session_id, claimed_at, heartbeat_at, expires_at';

export function currentClaim({ db }: Store, id: number) {
  return db.prepare(`SELECT ${publicFields} FROM claims WHERE taskid=? AND expires_at>?`).get(id, Date.now());
}

export function claimNext(store: Store, key: string, origin: Origin, options: {
  taskId?: number; leaseMs?: number; role?: 'available' | 'working' | 'review';
} = {}) {
  const project = findProject(store, key);
  const { db } = store;
  return transaction(db, () => {
    const { workflow } = projectConfig(store.home, project.id, project.initial);
    const role = options.role ?? 'available';
    if (role === 'working' && !options.taskId) throw new Error('Specify a ticket to resume working on');
    const statuses = workflow?.[role];
    if (!statuses?.length) throw new Error(`Configure workflow.${role} in ${project.key} first`);
    const available = typeof statuses === 'string' ? [statuses] : statuses;
    if (!workflow || available.some(status => workflow.completed.includes(status))) throw new Error('Cannot claim a completed status');
    const now = Date.now();
    const expiresAt = expiry(now, options.leaseMs ?? defaultLease);
    const expired = db.prepare(`DELETE FROM claims WHERE expires_at<=? AND taskid IN
      (SELECT id FROM tasks WHERE projectid=?) RETURNING ${publicFields}`).all(now, project.id);
    for (const row of expired) {
      recordEvent(store, origin, project.id, Number(row.taskid), 'places:claim.expired', row, null);
    }
    const row = db.prepare(`SELECT t.id FROM tasks t JOIN projects p ON p.id=t.projectid
      JOIN json_each(:available) role ON role.value=t.status
      WHERE t.projectid=:project AND p.archived_at IS NULL AND t.archived_at IS NULL
        AND (:requested IS NULL OR t.id=:requested) AND t.ready=1 AND t.blocked=0
        AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.taskid=t.id) AND NOT ${unresolved}
      ORDER BY role.key, t.position, t.id LIMIT 1`).get({
      project: project.id, requested: options.taskId ?? null,
      available: JSON.stringify(available), completed: JSON.stringify(workflow.completed ?? []),
    });
    if (!row) return null;
    const id = Number(row.id);
    const token = randomUUID();
    const claim = db.prepare(`INSERT INTO claims(taskid, token, owner, session_id, claimed_at, heartbeat_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${publicFields}`)
      .get(id, token, origin.actor, origin.sessionId ?? null, now, now, expiresAt)!;
    recordEvent(store, origin, project.id, id, 'places:claim.acquired', null, claim);
    return { task: getTask(store, id), token, expiresAt };
  });
}

export function assertClaim(store: Store, id: number, token: string, origin: Origin, now = Date.now()) {
  const claim = store.db.prepare(`SELECT ${publicFields} FROM claims WHERE taskid=? AND token=?
    AND owner=? AND session_id IS ? AND expires_at>?`).get(id, token, origin.actor, origin.sessionId ?? null, now);
  if (!claim) throw new Error('Claim expired or not owned by this worker');
  return claim;
}

export function changeClaim(store: Store, id: number, token: string, action: 'heartbeat' | 'release',
  origin: Origin, leaseMs = defaultLease) {
  const { db } = store;
  return transaction(db, () => {
    const now = Date.now();
    const before = assertClaim(store, id, token, origin, now);
    const task = getTask(store, id);
    if (action === 'release') {
      db.prepare('DELETE FROM claims WHERE taskid=?').run(id);
      recordEvent(store, origin, task.projectid, id, 'places:claim.released', before, null);
      return null;
    }
    const expiresAt = expiry(now, leaseMs);
    const after = db.prepare(`UPDATE claims SET heartbeat_at=?, expires_at=? WHERE taskid=? RETURNING ${publicFields}`)
      .get(now, expiresAt, id)!;
    recordEvent(store, origin, task.projectid, id, 'places:claim.heartbeat', before, after);
    return expiresAt;
  });
}
