import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './database.ts';
import { readEvents, type PlacesEvent } from './events.ts';

const triggers = new Set(['places:task.created', 'places:task.status_changed', 'places:task.ready_changed',
  'places:task.blocked', 'places:task.unblocked', 'places:task.updated', 'places:task.reordered',
  'places:task.archived', 'places:task.restored']);
type Choice = string | string[];
type Scalar = string | number | boolean | null;
export type NotificationRule = {
  id: string; enabled: true; event: string; action: { type: 'notify' };
  when?: { from?: Choice; to?: Choice; actor?: Choice; source?: Choice; ready?: boolean;
    properties?: Record<string, Scalar | Scalar[]> };
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const choices = (v: unknown) => Array.isArray(v) ? v : [v];

// Fail closed: misspelled filters must not broaden a rule. Future executable
// action types are deliberately not recognized by this notification worker.
export function notificationRule(raw: unknown): NotificationRule | undefined {
  if (!object(raw) || !only(raw, ['id','enabled','event','when','action']) || raw.enabled !== true ||
      typeof raw.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(raw.id) ||
      typeof raw.event !== 'string' || !triggers.has(raw.event) || !object(raw.action) ||
      raw.action.type !== 'notify' || !only(raw.action, ['type'])) return;
  const when = raw.when === undefined ? {} : raw.when;
  if (!object(when) || !only(when, ['from','to','ready','actor','source','properties'])) return;
  for (const key of ['from','to','source','actor']) {
    if (key in when && (!choices(when[key]).length || choices(when[key]).some(s => typeof s !== 'string' || !s))) return;
  }
  if ('ready' in when && typeof when.ready !== 'boolean') return;
  if ('properties' in when) {
    if (!object(when.properties)) return;
    for (const spec of Object.values(when.properties)) {
      if (!choices(spec).length || choices(spec).some(v => v !== null && !['string','number','boolean'].includes(typeof v))) return;
    }
  }
  return raw as NotificationRule;
}

export function matchesRule(rule: NotificationRule, event: PlacesEvent) {
  if (event.type !== rule.event || !event.task) return false;
  const w = rule.when ?? {};
  const { before, after } = event.changes;
  const matches = (spec: Choice | undefined, value: unknown) => spec === undefined || choices(spec).includes(value);
  if (!matches(w.from, before?.status) || !matches(w.to, after?.status) || !matches(w.actor, event.actor) ||
      !matches(w.source, event.source) || (w.ready !== undefined && w.ready !== after?.ready)) return false;
  const props = after?.properties;
  return Object.entries(w.properties ?? {}).every(([key, expected]) =>
    object(props) && Object.hasOwn(props, key) && choices(expected).includes(props[key]));
}

export function signature(rule: NotificationRule) {
  return createHash('sha256').update(JSON.stringify(rule)).digest('hex');
}

export function rulesFor(store: Store, projectId: number): NotificationRule[] {
  try {
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
    if (read(join(store.home, 'config.json'))?.automation?.enabled !== true) return [];
    const hooks: unknown = read(join(store.home, 'projects', String(projectId), 'config.json'))?.hooks;
    if (!Array.isArray(hooks)) return [];
    const ids = new Set<string>();
    const rules: NotificationRule[] = [];
    for (const hook of hooks) {
      const rule = notificationRule(hook);
      if (!rule) continue;
      if (ids.has(rule.id)) return [];
      ids.add(rule.id);
      rules.push(rule);
    }
    return rules;
  } catch {
    // A missing/partially edited config disables automation, not manual work.
    return [];
  }
}

function recursive(store: Store, event: PlacesEvent, id: string) {
  if (event.parentEventId === null) return false;
  return !!store.db.prepare(`WITH RECURSIVE chain(id,parent,project,depth) AS (
    SELECT id,parent_event_id,projectid,1 FROM events WHERE id=? UNION ALL
    SELECT e.id,e.parent_event_id,e.projectid,c.depth+1 FROM events e JOIN chain c ON e.id=c.parent WHERE c.depth<8
  ) SELECT 1 FROM chain c WHERE depth>=8 OR (project=? AND EXISTS (
    SELECT 1 FROM hook_runs h WHERE h.event_id=c.id AND h.hook_id=?)) LIMIT 1`)
    .get(event.parentEventId, event.project.id, id);
}

// Called exactly at event creation, inside the mutation transaction. Never
// sweep historical events when a user enables a rule or a new session starts.
export function enqueueMatches(store: Store, eventId: number, projectId: number, type: string) {
  if (!triggers.has(type)) return;
  const rules = rulesFor(store, projectId);
  if (!rules.length) return;
  const [event] = readEvents(store, eventId - 1, 1);
  for (const rule of rules) {
    if (!matchesRule(rule, event) || recursive(store, event, rule.id)) continue;
    store.db.prepare(`INSERT INTO hook_runs(event_id,hook_id,signature,action,created_at,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(event_id,hook_id) DO NOTHING`)
      .run(event.id, rule.id, signature(rule), rule.action.type, event.timestamp, event.timestamp);
  }
}
