import type { WorkflowConfig } from './config.ts';
import { createTask, type Origin } from './core.ts';
import { type Store, transaction } from './database.ts';
import { changeDependency, dependencies, unresolved } from './dependencies.ts';
import type { Project } from './projects.ts';
import { getTask, type Ticket, updateTask } from './tickets.ts';

export const pageSize = 20;
export type Filter = { query: string; mode: 'all' | 'ready' | 'blocked' | 'claimed' };
export const noFilter: Filter = { query: '', mode: 'all' };
export interface Card {
  id: number; key: string; version: number; name: string; description: string; status: string;
  blocked: boolean; ready: boolean; owner?: string; properties: Record<string, unknown>;
}
export type Column = { id: string; label: string; color?: string; completed: boolean; total: number; cards: Card[] };

// Undefined status selects the archive, across all columns. Count separately so
// the default completed view only fetches 20 ticket bodies, even with years of history.
export function ticketsFor(store: Store, project: Project, config: WorkflowConfig, status: string | undefined,
  filter: Filter = noFilter, page = 0) {
  const completed = config.workflow?.completed ?? [];
  const archive = status === undefined;
  const recent = archive || completed.includes(status);
  const blocked = `(t.blocked=1 OR ${unresolved})`;
  const conditions = ['t.projectid=:project', archive ? 't.archived_at IS NOT NULL' : 't.archived_at IS NULL AND t.status=:status'];
  const params: Record<string, string | number> = { project: project.id };
  if (!archive) params.status = status;
  if (filter.query) {
    conditions.push(`instr(lower(:prefix || t.number || ' ' || t.name || ' ' || t.description), lower(:query))>0`);
    params.prefix = `${project.key}-`;
    params.query = filter.query;
  }
  if (filter.mode === 'ready') conditions.push('t.ready=1');
  if (filter.mode === 'blocked') {
    conditions.push(blocked);
    params.completed = JSON.stringify(completed);
  }
  const now = Date.now();
  if (filter.mode === 'claimed') {
    conditions.push('EXISTS (SELECT 1 FROM claims WHERE taskid=t.id AND expires_at>:now)');
    params.now = now;
  }
  const where = conditions.join(' AND ');
  const total = Number(store.db.prepare(`SELECT count(*) AS n FROM tasks t WHERE ${where}`).get(params)?.n);
  const last = Math.max(0, Math.ceil(total / pageSize) - 1);
  const current = Math.min(Math.max(0, page), last);
  const order = archive ? 't.archived_at DESC, t.id DESC' : recent ? 't.status_entered_at DESC, t.id DESC' : 't.position, t.id';
  const rows = store.db.prepare(`SELECT t.id, t.number, t.version, t.status, t.name, t.description, t.ready,
    t.properties, ${blocked} AS blocked, c.owner FROM tasks t LEFT JOIN claims c ON c.taskid=t.id AND c.expires_at>:now
    WHERE ${where} ORDER BY ${order} ${recent ? 'LIMIT :limit OFFSET :offset' : ''}`)
    .all({ ...params, now, completed: JSON.stringify(completed), ...(recent ? { limit: pageSize, offset: current * pageSize } : {}) });
  const cards: Card[] = rows.map(r => ({ id: Number(r.id), key: `${project.key}-${r.number}`, version: Number(r.version),
    name: String(r.name), description: String(r.description), status: String(r.status), blocked: !!r.blocked, ready: !!r.ready,
    owner: r.owner === null ? undefined : String(r.owner), properties: JSON.parse(String(r.properties)) }));
  return { total, cards, current, last };
}

export function boardColumns(store: Store, project: Project, config: WorkflowConfig, filter: Filter): Column[] {
  const statuses = [...config.statuses];
  for (const row of store.db.prepare('SELECT DISTINCT status FROM tasks WHERE projectid=? AND archived_at IS NULL').all(project.id)) {
    if (!statuses.some(s => s.id === row.status)) statuses.push({ id: String(row.status), label: `Unknown: ${row.status}` });
  }
  return statuses.map(s => ({ ...s, label: s.label ?? s.id, completed: !!config.workflow?.completed.includes(s.id),
    ...ticketsFor(store, project, config, s.id, filter) }));
}

export type Draft = Pick<Ticket, 'name' | 'description' | 'ready' | 'status' | 'properties'> & {
  blockedReason: string | null; requires: string[];
};
export function saveTicket(store: Store, project: Project, draft: Draft, origin: Origin,
  previous?: { ticket: Ticket; requires: string[] }) {
  return transaction(store.db, () => {
    const { requires, blockedReason, ...fields } = draft;
    const id = previous?.ticket.id ?? createTask(store, project.key, fields, origin).id;
    const links = dependencies(store, id).requires;
    if (previous && (links.length !== previous.requires.length || links.some(l => !previous.requires.includes(String(l.key))))) {
      throw new Error('Dependencies changed. Reopen the editor to review the new links.');
    }
    if (previous || blockedReason) updateTask(store, id, previous?.ticket.version ?? 1, { ...fields, blockedReason }, origin);
    const target = new Set(requires.map(k => k.trim().toUpperCase()));
    if (target.size !== requires.length) throw new Error('Duplicate dependency');
    for (const link of links) {
      if (!target.delete(String(link.key))) changeDependency(store, id, Number(link.id), 'remove', origin);
    }
    for (const key of target) {
      const [prefix, number] = key.split('-');
      if (prefix !== project.key || !/^\d+$/.test(number) || key !== `${project.key}-${Number(number)}`) {
        throw new Error(`Expected a ticket key like ${project.key}-1`);
      }
      const required = store.db.prepare('SELECT id FROM tasks WHERE projectid=? AND number=?').get(project.id, Number(number));
      if (!required) throw new Error(`Ticket ${key} not found`);
      changeDependency(store, id, Number(required.id), 'add', origin);
    }
    return getTask(store, id);
  });
}
