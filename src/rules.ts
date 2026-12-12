import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { validAgent, type AgentAction } from './agent.ts';
import { resolvePrompt, type PromptAction } from './prompt.ts';
import { destination } from './webhook.ts';
import type { Store } from './database.ts';
import { recentTriggers, readEvents, type PlacesEvent } from './events.ts';

const triggers = new Set(['places:task.created', 'places:task.status_changed', 'places:task.ready_changed',
  'places:task.blocked', 'places:task.unblocked', 'places:task.updated', 'places:task.reordered',
  'places:task.archived', 'places:task.restored']);
type Choice = string | string[];
type Scalar = string | number | boolean | null;
export type CommandAction = { type: 'command'; executable: string; args: string[]; timeoutMs?: number; retries?: number };
export type WebhookAction = { type: 'webhook'; url: string; bearerEnv?: string; timeoutMs?: number; retries?: number };
export type Rule = {
  id: string; enabled: true; event: string; action: { type: 'notify' } | CommandAction | WebhookAction | PromptAction | AgentAction;
  when?: { from?: Choice; to?: Choice; actor?: Choice; source?: Choice; ready?: boolean;
    properties?: Record<string, Scalar | Scalar[]> };
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const choices = (v: unknown) => Array.isArray(v) ? v : [v];

function validAction(a: Record<string, unknown>) {
  if (a.type === 'agent') return validAgent(a);
  if (a.type === 'notify') return only(a, ['type']);
  const bound = (v: unknown, min: number, max: number) => v === undefined ||
    (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max);
  if (!bound(a.timeoutMs, 100, 20000) || !bound(a.retries, 0, 3)) return false;
  if (a.type === 'webhook') return only(a, ['type','url','bearerEnv','timeoutMs','retries']) && !!destination(a.url) &&
    (a.bearerEnv === undefined || (typeof a.bearerEnv === 'string' && /^PLACES_WEBHOOK_[A-Z0-9_]+$/.test(a.bearerEnv)));
  const literal = (v: unknown) => typeof v === 'string' && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(v);
  return a.type === 'command' && only(a, ['type','executable','args','timeoutMs','retries']) &&
    typeof a.executable === 'string' && literal(a.executable) && isAbsolute(a.executable) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/].+\.exe$/i.test(a.executable)) &&
    Array.isArray(a.args) && a.args.every(literal);
}

export function notificationRule(raw: unknown) {
  const rule = parseRule(raw);
  return rule?.action.type === 'notify' ? rule : undefined;
}

// Fail closed: misspelled filters must not broaden a rule.
export function parseRule(raw: unknown, home?: string): Rule | undefined {
  if (!object(raw) || !only(raw, ['id','enabled','event','when','action']) || raw.enabled !== true ||
      typeof raw.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(raw.id) ||
      typeof raw.event !== 'string' || !triggers.has(raw.event) || !object(raw.action)) return;
  const prompt = raw.action.type === 'prompt' ? resolvePrompt(raw.action, home) : undefined;
  if (!prompt && !validAction(raw.action)) return;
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
  return prompt ? { ...raw as Rule, action: prompt } : raw as Rule;
}

export function matchesRule(rule: Rule, event: PlacesEvent) {
  if (event.type !== rule.event || !event.task) return false;
  // Prompt turns must not trigger more prompt turns through agent writes.
  if (rule.action.type === 'prompt' && (event.actor !== 'user' || !['ui','command'].includes(event.source) || event.parentEventId !== null)) return false;
  const w = rule.when ?? {};
  const { before, after } = event.changes;
  const matches = (spec: Choice | undefined, value: unknown) => spec === undefined || choices(spec).includes(value);
  if (!matches(w.from, before?.status) || !matches(w.to, after?.status) || !matches(w.actor, event.actor) ||
      !matches(w.source, event.source) || (w.ready !== undefined && w.ready !== after?.ready)) return false;
  const props = after?.properties;
  return Object.entries(w.properties ?? {}).every(([key, expected]) =>
    object(props) && Object.hasOwn(props, key) && choices(expected).includes(props[key]));
}

export function signature(rule: Rule) {
  return createHash('sha256').update(JSON.stringify(rule)).digest('hex');
}

export function trusted(store: Store, projectId: number, rule: Rule) {
  return rule.action.type === 'notify' || !!store.db.prepare('SELECT 1 FROM hook_trust WHERE projectid=? AND hook_id=? AND signature=?')
    .get(projectId, rule.id, signature(rule));
}

export function setTrust(store: Store, projectId: number, rule: Rule, approve: boolean) {
  if (approve) store.db.prepare(`INSERT INTO hook_trust VALUES (?,?,?,?) ON CONFLICT(projectid,hook_id)
    DO UPDATE SET signature=excluded.signature, approved_at=excluded.approved_at`)
    .run(projectId, rule.id, signature(rule), Date.now());
  else store.db.prepare('DELETE FROM hook_trust WHERE projectid=? AND hook_id=? AND signature=?')
    .run(projectId, rule.id, signature(rule));
}

export function rulesFor(store: Store, projectId: number): Rule[] {
  try {
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
    if (read(join(store.home, 'config.json'))?.automation?.enabled !== true) return [];
    const hooks: unknown = read(join(store.home, 'projects', String(projectId), 'config.json'))?.hooks;
    if (!Array.isArray(hooks)) return [];
    const ids = new Set<string>();
    const rules: Rule[] = [];
    for (const hook of hooks) {
      const rule = parseRule(hook, store.home);
      if (!rule) continue;
      if (ids.has(rule.id)) return [];
      ids.add(rule.id);
      if (trusted(store, projectId, rule)) rules.push(rule);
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

function eligible(store: Store, rule: Rule, event: PlacesEvent) {
  return matchesRule(rule, event) && !recursive(store, event, rule.id);
}

// Never enqueue, dispatch, resolve credentials, claim tickets or replay old effects.
// Enablement and approval are shown separately so disabled drafts can be tested.
export function dryRun(store: Store, projectId: number, rule: Rule) {
  const events = recentTriggers(store, projectId, rule.event);
  const hits = events.filter(event => eligible(store, rule, event)).map(event => ({
    id: event.id, ticket: event.task!.key, source: event.source, status: event.changes.status,
  }));
  let globalEnabled = false;
  try { globalEnabled = JSON.parse(readFileSync(join(store.home, 'config.json'), 'utf8'))?.automation?.enabled === true; }
  catch { /* Same fail-closed behavior as rulesFor. */ }
  return { examined: events.length, hits, globalEnabled, approved: trusted(store, projectId, rule) };
}

// Called exactly at event creation, inside the mutation transaction. Never
// sweep historical events when a user enables a rule or a new session starts.
export function enqueueMatches(store: Store, eventId: number, projectId: number, type: string) {
  if (!triggers.has(type)) return;
  const rules = rulesFor(store, projectId);
  if (!rules.length) return;
  const [event] = readEvents(store, eventId - 1, 1);
  for (const rule of rules) {
    if (!eligible(store, rule, event)) continue;
    store.db.prepare(`INSERT INTO hook_runs(event_id,hook_id,signature,action,created_at,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(event_id,hook_id) DO NOTHING`)
      .run(event.id, rule.id, signature(rule), rule.action.type, event.timestamp, event.timestamp);
  }
}
