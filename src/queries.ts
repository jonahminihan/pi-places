import type { Store } from './database.ts';
import { unresolved } from './dependencies.ts';
import type { Project } from './projects.ts';
import { settings } from './settings.ts';

export function resolveKey(store: Store, key: string) {
  const match = /^([A-Z][A-Z0-9]*)-([1-9][0-9]*)$/i.exec(key);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('Expected a full ticket key like PL-42');
  const row = store.db.prepare(`SELECT t.id, p.key FROM tasks t JOIN projects p ON p.id=t.projectid
    WHERE p.key=? AND t.number=? AND p.archived_at IS NULL`).get(match[1], Number(match[2]));
  if (!row) throw new Error(`Unknown ticket ${key}`);
  return { id: Number(row.id), project: String(row.key) };
}

export interface Page { offset?: number; limit?: number }
export function bounds({ offset = 0, limit = 20 }: Page) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('Use a nonnegative offset and a limit of 1–50');
  }
  return { offset, limit };
}
export function pageOf<T>(rows: T[], page: Page) {
  const { offset, limit } = bounds(page);
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

export interface Search extends Page {
  status?: string; query?: string; archived?: boolean; ready?: boolean; blocked?: boolean; claimed?: boolean;
}
export function searchTickets(store: Store, project: Project, search: Search) {
  const { limit, offset } = bounds(search);
  const { config } = settings(store, project);
  const conditions = ['t.projectid=:project', search.archived ? 't.archived_at IS NOT NULL' : 't.archived_at IS NULL'];
  const params: Record<string, string | number> = { project: project.id, prefix: `${project.key}-`, now: Date.now(),
    completed: JSON.stringify(config.workflow?.completed ?? []), take: limit + 1, offset };
  if (search.query) {
    conditions.push(`instr(lower(:prefix || t.number || ' ' || t.name || ' ' || t.description),lower(:query))>0`);
    params.query = search.query;
  }
  if (search.status !== undefined) { conditions.push('t.status=:status'); params.status = search.status; }
  if (search.ready !== undefined) { conditions.push('t.ready=:ready'); params.ready = Number(search.ready); }
  if (search.claimed !== undefined) conditions.push(search.claimed ? 'c.owner IS NOT NULL' : 'c.owner IS NULL');
  const blocked = `(t.blocked=1 OR ${unresolved})`;
  if (search.blocked !== undefined) conditions.push(search.blocked ? blocked : `NOT ${blocked}`);
  const rows = store.db.prepare(`SELECT :prefix || t.number AS key,t.name,t.version,t.status,t.ready,t.blocked,
    ${blocked} AS effectivelyBlocked,c.owner FROM tasks t LEFT JOIN claims c ON c.taskid=t.id AND c.expires_at>:now
    WHERE ${conditions.join(' AND ')} ORDER BY t.number DESC LIMIT :take OFFSET :offset`).all(params);
  return pageOf(rows.map(r => ({ ...r, ready: !!r.ready, blocked: !!r.blocked, effectivelyBlocked: !!r.effectivelyBlocked })), search);
}

export function timeline(store: Store, id: number, kind: 'comments' | 'history', page: Page) {
  const { offset, limit } = bounds(page);
  const rows = store.db.prepare(kind === 'comments'
    ? 'SELECT id,author,body,created_at FROM comments WHERE taskid=? ORDER BY id DESC LIMIT ? OFFSET ?'
    : 'SELECT * FROM events WHERE taskid=? ORDER BY id DESC LIMIT ? OFFSET ?').all(id, limit + 1, offset);
  return pageOf(rows.map(row => kind === 'history' ? { ...row, changes: JSON.parse(String(row.changes)) } : row), page);
}
