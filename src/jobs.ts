import { randomUUID } from 'node:crypto';
import { recordEvent, type Origin } from './core.ts';
import { transaction, type Store } from './database.ts';
import { readEvents } from './events.ts';
import { promptMessage, type PromptTarget } from './prompt.ts';
import { postWebhook } from './webhook.ts';
import { runCommand } from './command.ts';
import { rulesFor, signature } from './rules.ts';

const leaseMs = 30_000;
interface Lease { id: number; token: string }
type State = 'pending' | 'leased' | 'running' | 'completed' | 'failed' | 'ambiguous' | 'canceled';
interface Job {
  id: number; event_id: number; hook_id: string; action: string; attempts: number; state: State;
  signature: string; projectid: number; taskid: number; cancel_requested: number;
}
const joined = `SELECT j.*, e.projectid, e.taskid FROM hook_runs j JOIN events e ON e.id=j.event_id`;

export function jobHistory(store: Store, projectId: number) {
  return store.db.prepare(`SELECT j.id,j.hook_id,j.action,j.state,j.attempts,j.outcome,j.updated_at,t.number
    FROM hook_runs j JOIN events e ON e.id=j.event_id LEFT JOIN tasks t ON t.id=e.taskid
    WHERE e.projectid=? ORDER BY j.updated_at DESC,j.id DESC LIMIT 100`).all(projectId);
}

export function controlJob(store: Store, projectId: number, id: number, action: 'retry' | 'cancel', origin: Origin) {
  transaction(store.db, () => {
    const row = store.db.prepare(`${joined} WHERE j.id=? AND e.projectid=?`).get(id, projectId);
    if (!row) throw new Error('Unknown job');
    const job = row as unknown as Job;
    if (action === 'retry' && ['failed','ambiguous'].includes(job.state)) {
      transition(store, job, 'pending', 'Manual retry requested', Date.now(), origin);
    } else if (action === 'cancel' && ['pending','leased'].includes(job.state)) {
      transition(store, job, 'canceled', 'Canceled by user', Date.now(), origin);
    } else if (action === 'cancel' && job.state === 'running' && ['command','webhook'].includes(job.action)) {
      store.db.prepare("UPDATE hook_runs SET cancel_requested=1,outcome='Stopping delivery' WHERE id=?").run(id);
    } else throw new Error('Job state changed; refresh before retrying');
  });
}

function transition(store: Store, job: Job, state: State, outcome: string | null, now: number, origin?: Origin) {
  const running = state === 'running';
  store.db.prepare(`UPDATE hook_runs SET state=?, updated_at=?, outcome=?, lease_until=?, cancel_requested=0, available_at=0,
    lease_token=CASE WHEN ? THEN lease_token ELSE NULL END WHERE id=?`)
    .run(state, now, outcome, running ? now + leaseMs : null, Number(running), job.id);
  const summary = { jobId: job.id, hookId: job.hook_id, action: job.action, attempt: job.attempts };
  recordEvent(store, { actor: 'Places', source: 'hook', ...origin, parentEventId: job.event_id }, job.projectid, job.taskid,
    `places:hook.${running ? 'started' : state === 'pending' ? 'retry_requested' : state}`, { ...summary, state: job.state }, { ...summary, state, outcome });
}

// Only abandoned reservations can be safely retried. An expired running job
// might already have produced a side effect, so it needs human reconciliation.
function recover(store: Store, now: number) {
  store.db.prepare(`UPDATE hook_runs SET state='pending', owner=NULL, lease_token=NULL, lease_until=NULL, updated_at=?
    WHERE state='leased' AND lease_until<=?`).run(now, now);
  const abandoned = store.db.prepare(`${joined} WHERE j.state='running' AND j.lease_until<=?`).all(now);
  for (const row of abandoned) transition(store, row as unknown as Job, 'ambiguous', 'Delivery interrupted; check before retrying', now);
}

export function reserveNotification(store: Store) { return reserve(store, 'notify'); }

function reserve(store: Store, action: 'notify' | 'command' | 'webhook'): Lease | undefined {
  if (!store.runtimeId) throw new Error('A worker runtime ID is required');
  const { db } = store;
  // Avoid taking a writer lock on every idle poll in every Pi process.
  if (!db.prepare(`SELECT 1 FROM hook_runs WHERE (state='pending' AND action=? AND available_at<=?) OR lease_until<=? LIMIT 1`)
    .get(action, Date.now(), Date.now())) return;
  return transaction(db, () => {
    const now = Date.now();
    recover(store, now);
    if (action !== 'notify' && db.prepare(`SELECT 1 FROM hook_runs WHERE action=? AND state IN ('leased','running')`).get(action)) return;
    const token = randomUUID();
    const row = db.prepare(`UPDATE hook_runs SET owner=?, lease_token=?, state='leased', lease_until=?, updated_at=?, attempts=attempts+1
      WHERE id=(SELECT id FROM hook_runs WHERE action=? AND state='pending' AND available_at<=? ORDER BY id LIMIT 1) RETURNING id`)
      .get(store.runtimeId!, token, now + leaseMs, now, action, now);
    return row ? { id: Number(row.id), token } : undefined;
  });
}

function owned(store: Store, lease: Lease, state: State, now: number) {
  const row = store.db.prepare(`${joined} WHERE j.id=? AND j.lease_token=? AND j.owner=? AND j.state=? AND j.lease_until>?`)
    .get(lease.id, lease.token, store.runtimeId ?? null, state, now);
  if (!row) throw new Error('Hook lease expired or no longer owned');
  return row as unknown as Job;
}

export function startNotification(store: Store, lease: Lease) { return start(store, lease, 'notify'); }

function start(store: Store, lease: Lease, action: string) {
  return transaction(store.db, () => {
    const now = Date.now();
    const job = owned(store, lease, 'leased', now);
    const active = store.db.prepare('SELECT 1 FROM projects WHERE id=? AND archived_at IS NULL').get(job.projectid);
    const rule = rulesFor(store, job.projectid).find(r => r.id === job.hook_id);
    if (!active || !rule || rule.action.type !== action || job.action !== action || signature(rule) !== job.signature) {
      transition(store, job, 'canceled', 'Project or rule disabled or changed', now);
      return;
    }
    const [event] = readEvents(store, job.event_id - 1, 1);
    transition(store, job, 'running', null, now);
    const status = event.changes.status;
    const change = status ? `${status.from} → ${status.to}` : event.type.slice(7);
    const message = `Places · ${rule.id} · ${event.task!.key} · ${change}`.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    return { message, rule, event, idempotencyKey: `places:${event.id}:${rule.id}` };
  });
}

export function finishNotification(store: Store, lease: Lease, success: boolean) {
  transaction(store.db, () => {
    const now = Date.now();
    transition(store, owned(store, lease, 'running', now), success ? 'completed' : 'failed',
      success ? null : 'Notification failed', now);
  });
}

export function deliverNext(store: Store, notify: (message: string) => void) {
  const lease = reserveNotification(store);
  if (!lease) return;
  const delivery = startNotification(store, lease);
  if (!delivery) return;
  try {
    notify(delivery.message); // No SQLite transaction is held during delivery.
  } catch {
    // Keep raw exception details out of both the event log and Pi's console.
    finishNotification(store, lease, false);
    return;
  }
  finishNotification(store, lease, true);
}

// Never let an arbitrary interactive worker consume another session's model budget.
// Unroutable prompts expire visibly instead of being replayed in a new session.
export function deliverPrompt(store: Store, target: PromptTarget) {
  if (!store.runtimeId) return;
  const session = target.sessionId();
  const eligible = `${joined} WHERE j.action='prompt' AND j.state='pending' AND
    ((e.runtime_id=? AND e.session_id=?) OR e.runtime_id IS NULL OR e.session_id IS NULL OR j.updated_at<=?)
    ORDER BY j.id LIMIT 1`;
  const find = () => store.db.prepare(eligible).get(store.runtimeId!, session, Date.now() - 60000);
  if (!find()) return;
  const claim = transaction(store.db, () => {
    const job = find() as unknown as Job & { updated_at: number } | undefined;
    if (!job) return;
    const now = Date.now();
    const [source] = readEvents(store, job.event_id - 1, 1);
    if (!session || source.runtimeId !== store.runtimeId || source.sessionId !== session || job.updated_at <= now - 60000) {
      transition(store, job, 'failed', 'Originating Pi session unavailable or delivery expired', now);
      return;
    }
    const lease = { id: job.id, token: randomUUID() };
    store.db.prepare(`UPDATE hook_runs SET state='leased', owner=?, lease_token=?, lease_until=?, attempts=attempts+1 WHERE id=?`)
      .run(store.runtimeId!, lease.token, now + leaseMs, job.id);
    const delivery = start(store, lease, 'prompt');
    if (delivery?.rule.action.type !== 'prompt') return;
    return { lease, text: promptMessage(delivery.rule.action, delivery.event, delivery.rule.id) };
  });
  if (!claim) return;
  let failure: string | undefined;
  try {
    if (target.sessionId() !== session) failure = 'Originating Pi session unavailable';
    else if (!target.hasModel()) failure = 'No model selected in originating Pi session';
    else target.send(claim.text, target.isIdle() ? { expandPromptTemplates: false } :
      { deliverAs: 'followUp', expandPromptTemplates: false });
  } catch { failure = 'Pi prompt submission failed'; }
  transaction(store.db, () => {
    const now = Date.now();
    transition(store, owned(store, claim.lease, 'running', now), failure ? 'failed' : 'completed',
      failure ?? 'Submitted to Pi; model outcome not tracked', now);
  });
}

export async function deliverAction(store: Store, kind: 'command' | 'webhook', shutdown: AbortSignal) {
  if (shutdown.aborted) return;
  const lease = reserve(store, kind);
  if (!lease) return;
  const delivery = start(store, lease, kind);
  if (!delivery || delivery.rule.action.type !== kind) return;
  const { event, idempotencyKey } = delivery;
  const action = delivery.rule.action;
  const stop = new AbortController();
  const watch = setInterval(() => {
    try {
      const job = owned(store, lease, 'running', Date.now());
      if (job.cancel_requested || !rulesFor(store, job.projectid).some(r => signature(r) === job.signature)) stop.abort();
    } catch { stop.abort(); }
  }, 200);
  const signal = AbortSignal.any([shutdown, stop.signal]);
  let result: string, retryable = true;
  try {
    if (action.type === 'webhook') {
      ({ outcome: result, retryable } = await postWebhook(action, event, idempotencyKey, signal));
    } else result = await runCommand(store.home, action, event, idempotencyKey, signal);
  } finally { clearInterval(watch); }
  transaction(store.db, () => {
    const now = Date.now();
    const job = owned(store, lease, 'running', now);
    if (result === 'completed') transition(store, job, 'completed', null, now);
    else if (result === 'canceled' || job.cancel_requested) transition(store, job, 'canceled', 'Stopped; check for partial effects', now);
    else {
      transition(store, job, 'failed', result, now);
      if (retryable && job.attempts <= (action.retries ?? 0)) {
        const due = now + 1000 * 2 ** (job.attempts - 1);
        transition(store, { ...job, state: 'failed' }, 'pending', `Retry scheduled: ${result}`, now);
        store.db.prepare('UPDATE hook_runs SET available_at=? WHERE id=?').run(due, job.id);
      }
    }
  });
}
