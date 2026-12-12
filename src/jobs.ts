import { agentFiles, type AgentRunner } from './agent.ts';
import { assertClaim, changeClaim, claimNext } from './claims.ts';
import { dependencies } from './dependencies.ts';
import { activeTask, addComment, configFor, updateTask } from './tickets.ts';
import { randomUUID } from 'node:crypto';
import { recordEvent, type Origin } from './core.ts';
import { transaction, type Store } from './database.ts';
import { readEvents } from './events.ts';
import { promptMessage, type PromptTarget } from './prompt.ts';
import { postWebhook } from './webhook.ts';
import { runCommand } from './command.ts';
import { rulesFor, signature, type Rule } from './rules.ts';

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
    WHERE e.projectid=? ORDER BY (j.state IN ('pending','leased','running')) DESC,j.updated_at DESC,j.id DESC LIMIT 100`).all(projectId);
}

export function jobDetails(store: Store, projectId: number, id: number) {
  const job = store.db.prepare(`SELECT j.id,j.hook_id,j.state,j.action,j.attempts,j.created_at,j.updated_at,j.available_at,
    j.outcome,e.id AS event_id,e.source,e.type,p.key,t.number FROM hook_runs j JOIN events e ON e.id=j.event_id
    JOIN projects p ON p.id=e.projectid JOIN tasks t ON t.id=e.taskid WHERE e.projectid=? AND j.id=?`).get(projectId, id);
  if (!job) throw new Error('Unknown job');
  // Only lifecycle metadata, never event snapshots, action definitions or leases.
  const history = store.db.prepare(`SELECT type,created_at,json_extract(changes,'$.after.attempt') AS attempt,
    json_extract(changes,'$.after.outcome') AS outcome, json_extract(changes,'$.after.turns') AS turns,
    json_extract(changes,'$.after.tools') AS tools FROM events WHERE projectid=? AND parent_event_id=?
    AND (type GLOB 'places:hook.*' OR type='places:agent.progress') AND json_extract(changes,'$.after.jobId')=?
    ORDER BY id DESC LIMIT 100`).all(projectId, job.event_id, id);
  return { job, history };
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
    } else if (action === 'cancel' && job.state === 'running' && ['command','webhook','agent'].includes(job.action)) {
      store.db.prepare("UPDATE hook_runs SET cancel_requested=1,outcome='Stopping delivery' WHERE id=?").run(id);
    } else throw new Error('Job state changed; refresh before retrying');
  });
}

function agentOrigin(job: Job): Origin {
  return { actor: `Agent ${job.hook_id} #${job.id}`, source: 'agent', sessionId: `agent:${job.id}:${job.attempts}`, parentEventId: job.event_id };
}

function transition(store: Store, job: Job, state: State, outcome: string | null, now: number, origin?: Origin) {
  const running = state === 'running';
  store.db.prepare(`UPDATE hook_runs SET state=?, updated_at=?, outcome=?, lease_until=?, cancel_requested=0, available_at=0,
    lease_token=CASE WHEN ? THEN lease_token ELSE NULL END WHERE id=?`)
    .run(state, now, outcome, running ? now + leaseMs : null, Number(running), job.id);
  const summary = { jobId: job.id, hookId: job.hook_id, action: job.action, attempt: job.attempts };
  if (job.action === 'agent' && state !== 'pending') {
    const agent = agentOrigin(job);
    if (!running) {
      // Fence cleanup by attempt, including crash recovery and archived projects.
      const claim = store.db.prepare(`DELETE FROM claims WHERE taskid=? AND owner=? AND session_id=?
        RETURNING taskid,owner,session_id,claimed_at,heartbeat_at,expires_at`).get(job.taskid, agent.actor, agent.sessionId!);
      if (claim) recordEvent(store, agent, job.projectid, job.taskid, 'places:claim.released', claim, null);
    }
    recordEvent(store, agent, job.projectid, job.taskid, `places:agent.${running ? 'started' : state}`, null, { ...summary, state, outcome });
  }
  recordEvent(store, { actor: 'Places', source: 'hook', ...origin, parentEventId: job.event_id }, job.projectid, job.taskid,
    `places:hook.${running ? 'started' : state === 'pending' ? 'retry_requested' : state}`, { ...summary, state: job.state }, { ...summary, state, outcome });
}

// Persist the stop decision in the same transaction as the Settings change.
// A rapid re-enable must never revive work that a worker hasn't polled yet.
export function stopJobs(store: Store, origin: Origin, projectId?: number,
  shouldStop: (id: string, fingerprint: string) => boolean = () => true) {
  if (!store.db.isTransaction) throw new Error('Stopping jobs requires a transaction');
  const active = store.db.prepare(`${joined} WHERE j.state IN ('pending','leased','running')
    AND (? IS NULL OR e.projectid=?)`).all(projectId ?? null, projectId ?? null);
  for (const row of active) {
    const job = row as unknown as Job;
    if (!shouldStop(job.hook_id, job.signature)) continue;
    if (job.state === 'running') {
      store.db.prepare("UPDATE hook_runs SET cancel_requested=1,outcome='Stopping delivery' WHERE id=?").run(job.id);
    } else transition(store, job, 'canceled', 'Automation disabled, changed or revoked', Date.now(), origin);
  }
}

export function setTrust(store: Store, projectId: number, rule: Rule, approve: boolean,
  origin: Origin = { actor: 'user', source: 'settings' }) {
  transaction(store.db, () => {
    const fingerprint = signature(rule);
    if (approve) store.db.prepare(`INSERT INTO hook_trust VALUES (?,?,?,?) ON CONFLICT(projectid,hook_id)
      DO UPDATE SET signature=excluded.signature, approved_at=excluded.approved_at`)
      .run(projectId, rule.id, fingerprint, Date.now());
    else store.db.prepare('DELETE FROM hook_trust WHERE projectid=? AND hook_id=? AND signature=?')
      .run(projectId, rule.id, fingerprint);
    stopJobs(store, origin, projectId, (id, hash) => id === rule.id && (approve ? hash !== fingerprint : hash === fingerprint));
  });
}

// A restored snapshot cannot know which effects occurred after backup. Never
// re-run queued work or inherit another installation's approvals and leases.
export function resetRestoredJobs(store: Store) {
  transaction(store.db, () => {
    const origin = { actor: 'Places', source: 'restore' };
    const now = Date.now();
    store.db.exec('DELETE FROM hook_trust');
    for (const row of store.db.prepare(`${joined} WHERE j.state IN ('pending','leased','running')`).all()) {
      const job = row as unknown as Job;
      transition(store, job, job.state === 'running' ? 'ambiguous' : 'canceled',
        'Backup restored; check original effects before retrying', now, origin);
    }
    const claims = store.db.prepare(`DELETE FROM claims RETURNING taskid,owner,session_id,claimed_at,heartbeat_at,expires_at`).all();
    for (const claim of claims) {
      const project = store.db.prepare('SELECT projectid FROM tasks WHERE id=?').get(claim.taskid)!;
      recordEvent(store, origin, Number(project.projectid), Number(claim.taskid), 'places:claim.released', claim, null);
    }
  });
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

function reserve(store: Store, action: 'notify' | 'command' | 'webhook' | 'agent'): Lease | undefined {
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
    if (rule.action.type === 'agent') {
      const current = store.db.prepare('SELECT version FROM tasks WHERE id=?').get(job.taskid);
      if (current?.version !== event.changes.after?.version) {
        transition(store, job, 'canceled', 'Ticket changed since triggering event', now);
        return;
      }
    }
    if (action !== 'agent') transition(store, job, 'running', null, now);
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

export async function deliverAgent(store: Store, shutdown: AbortSignal, run: AgentRunner) {
  if (shutdown.aborted) return;
  const lease = reserve(store, 'agent');
  if (!lease) return;
  const work = transaction(store.db, () => {
    const delivery = start(store, lease, 'agent');
    if (delivery?.rule.action.type !== 'agent') return;
    const action = delivery.rule.action;
    const job = owned(store, lease, 'leased', Date.now());
    const origin = agentOrigin(job);
    const handoffAllowed = () => {
      if (!action.reviewStatus) return true;
      const task = activeTask(store, job.taskid);
      const roles = configFor(store, task).workflow;
      return roles?.working === task.status && roles.review === action.reviewStatus &&
        roles.review !== roles.working && !roles.completed.includes(roles.review);
    };
    let claim;
    try {
      if (!handoffAllowed()) {
        transition(store, job, 'failed', 'Check working and review status assignments', Date.now());
        return;
      }
      claim = claimNext(store, delivery.event.project.key, origin, { taskId: job.taskid, role: action.role, leaseMs });
    } catch {
      transition(store, job, 'failed', 'Could not claim; check project workflow role', Date.now());
      return;
    }
    if (!claim) {
      transition(store, job, 'canceled', 'Unavailable, blocked, not ready or already claimed', Date.now());
      return;
    }
    transition(store, job, 'running', null, Date.now());
    addComment(store, job.taskid, `Started ${action.role} work · ${action.provider}/${action.model}.`, origin);
    return { claim, action, origin, handoffAllowed };
  });
  if (!work) return;
  const { claim, action, origin } = work;
  const id = claim.task.id;
  const stop = new AbortController();
  const timeout = AbortSignal.timeout(action.timeoutMs);
  const signal = AbortSignal.any([shutdown, stop.signal, timeout]);
  let turns = 0, tools = 0, lastUpdate = Date.now(), heartbeat = lastUpdate;
  const valid = (job: Job) => {
    if (job.cancel_requested || !rulesFor(store, job.projectid).some(r => r.id === job.hook_id && signature(r) === job.signature)) return false;
    try {
      assertClaim(store, id, claim.token, origin);
      return activeTask(store, id).version === claim.task.version && !dependencies(store, id).effectivelyBlocked && work.handoffAllowed();
    } catch { return false; }
  };
  const watch = setInterval(() => {
    try {
      const now = Date.now();
      const job = owned(store, lease, 'running', now);
      if (!valid(job)) return stop.abort();
      if (now - heartbeat < 10000) return;
      transaction(store.db, () => {
        owned(store, lease, 'running', Date.now());
        changeClaim(store, id, claim.token, 'heartbeat', origin, leaseMs);
        store.db.prepare('UPDATE hook_runs SET lease_until=?,updated_at=? WHERE id=?').run(now + leaseMs, now, job.id);
        heartbeat = now;
        if (now - lastUpdate >= 300000) {
          const progress = { jobId: job.id, turns, tools };
          addComment(store, id, `Still working: ${turns} turns finished, ${tools} tool calls started.`, origin);
          recordEvent(store, origin, job.projectid, id, 'places:agent.progress', null, progress);
          lastUpdate = now;
        }
      });
    } catch { stop.abort(); }
  }, 400);
  let report = '', files: ReturnType<typeof agentFiles> | undefined;
  try {
    files = agentFiles(action);
    signal.throwIfAborted();
    if (!valid(owned(store, lease, 'running', Date.now()))) stop.abort();
    signal.throwIfAborted();
    const interrupted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('Stopped')), { once: true }));
    const result = await Promise.race([interrupted, run({ action, task: claim.task, signal, files,
      progress: (n, count) => { turns = n; tools = count; } })]);
    report = result.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 4000);
  } catch { /* No raw provider exceptions or paths in history. */ }
  finally { clearInterval(watch); }
  transaction(store.db, () => {
    const now = Date.now();
    const job = owned(store, lease, 'running', now);
    const permitted = valid(job);
    let state: State = 'failed';
    let outcome = 'Agent failed; check model, policy and workspace';
    if (!permitted || shutdown.aborted || stop.signal.aborted) {
      state = 'canceled'; outcome = 'Stopped or ticket/approval changed';
    } else if (timeout.aborted) outcome = 'Agent timed out';
    else if (report && files && action.reviewStatus && !files.hasChange()) {
      outcome = 'No changed file for review; handoff skipped';
    } else if (report && files) {
      try {
        // The move and any matching jobs stay invisible until commit. Roll them
        // back together if the staged replacement fails its final content check.
        const staged = files;
        const file = transaction(store.db, () => {
          if (action.reviewStatus) updateTask(store, id, claim.task.version, { status: action.reviewStatus }, origin);
          return staged.commit();
        });
        outcome = file ? `Updated ${file}` : 'No file changes';
        if (action.reviewStatus) outcome += `; moved to ${action.reviewStatus}`;
        state = 'completed';
      } catch { outcome = 'File changed or could not be saved'; }
    }
    if (store.db.prepare(`SELECT 1 FROM tasks t JOIN projects p ON p.id=t.projectid WHERE t.id=? AND t.archived_at IS NULL AND p.archived_at IS NULL`).get(id)) {
      addComment(store, id, `Agent ${state}: ${outcome}.` + (state === 'completed' ? `\n\n${report}` : ''), origin);
    }
    transition(store, job, state, outcome, now);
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
