import { type Origin, recordEvent } from './core.ts';
import { type Store, transaction } from './database.ts';
import { activeTask, configFor, getTask } from './tickets.ts';

// The board and claim query must agree. Archiving an unfinished prerequisite
// doesn't satisfy it. A completed prerequisite that reopens blocks again.
export const unresolved = `EXISTS (
  SELECT 1 FROM dependencies d JOIN tasks required ON required.id=d.requires_id
  WHERE d.taskid=t.id AND required.status NOT IN (SELECT value FROM json_each(:completed))
)`;

export function dependencies(store: Store, id: number) {
  const task = getTask(store, id);
  const completed = configFor(store, task).workflow?.completed ?? [];
  const links = store.db.prepare(`SELECT t.id, t.name, t.status, t.archived_at, p.key || '-' || t.number AS key,
    d.taskid AS dependent FROM dependencies d JOIN tasks t ON t.id=CASE WHEN d.taskid=? THEN d.requires_id ELSE d.taskid END
    JOIN projects p ON t.projectid=p.id WHERE d.taskid=? OR d.requires_id=? ORDER BY t.id`).all(id, id, id);
  const requires = links.filter(row => row.dependent === id);
  const blockers = requires.filter(row => !completed.includes(String(row.status)));
  return { requires, blockers, blocks: links.filter(row => row.dependent !== id),
    effectivelyBlocked: task.blocked || blockers.length > 0 };
}

export function changeDependency(store: Store, id: number, requiresId: number, action: 'add' | 'remove', origin: Origin) {
  const { db } = store;
  transaction(db, () => {
    if (id === requiresId) throw new Error('A ticket cannot depend on itself');
    const task = activeTask(store, id);
    const required = action === 'add' ? activeTask(store, requiresId) : getTask(store, requiresId);
    if (task.projectid !== required.projectid) throw new Error('Dependencies must be in the same project');
    const link = { taskid: id, requires_id: requiresId };
    if (action === 'add') {
      const cycle = db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT ? UNION SELECT d.requires_id FROM dependencies d JOIN ancestors a ON a.id=d.taskid
      ) SELECT 1 FROM ancestors WHERE id=?`).get(requiresId, id);
      if (cycle) throw new Error('Dependency would create a cycle');
      const result = db.prepare('INSERT INTO dependencies VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, requiresId);
      if (!result.changes) throw new Error('Dependency already exists');
      recordEvent(store, origin, task.projectid, id, 'places:dependency.added', null, link);
    } else {
      if (!db.prepare('DELETE FROM dependencies WHERE taskid=? AND requires_id=?').run(id, requiresId).changes) {
        throw new Error('Dependency not found');
      }
      recordEvent(store, origin, task.projectid, id, 'places:dependency.removed', link, null);
    }
  });
}
