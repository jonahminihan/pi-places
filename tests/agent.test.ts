import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { pipeline } from '../examples/pipeline.ts';
import { agentSession, runSession } from '../src/agent-sdk.ts';
import { agentFiles, type AgentAction, type AgentRunner } from '../src/agent.ts';
import { claimNext, currentClaim } from '../src/claims.ts';
import { createProject, createTask } from '../src/core.ts';
import { openStore } from '../src/database.ts';
import { readEvents } from '../src/events.ts';
import { controlJob, deliverAgent, jobDetails, reserveNotification, setTrust } from '../src/jobs.ts';
import { projects } from '../src/projects.ts';
import { parseRule } from '../src/rules.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { getTask, listComments, updateTask } from '../src/tickets.ts';

const actor = { actor: 'user', source: 'ui', sessionId: 'human' };
async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'places-agent-'));
  const a = await openStore(home, 'a'), b = await openStore(home, 'b');
  t.after(() => { a.db.close(); b.db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  createProject(a, { key: 'PL', name: 'Example' }, actor);
  const project = projects(a)[0];
  const global = settings(a);
  saveSettings(a, global, global.config, true);
  const file = join(home, 'sample.txt');
  writeFileSync(file, 'original');
  const action: AgentAction = { type: 'agent', provider: 'anthropic', model: 'claude-sonnet-4-6', instruction: 'Review',
    role: 'available', timeoutMs: 600000, maxTurns: 5, workspace: home, files: ['sample.txt'], tools: ['read','edit'] };
  const hook = { id: 'worker', enabled: true, event: 'places:task.created', action };
  const edit = settings(a, project);
  saveSettings(a, edit, { ...edit.config, hooks: [hook] });
  const rule = parseRule(hook)!;
  setTrust(a, 1, rule, true);
  const create = (ready = true) => createTask(a, 'PL', { name: 'Example', status: 'todo', ready }, actor).id;
  const jobs = () => b.db.prepare('SELECT * FROM hook_runs ORDER BY id').all();
  const shutdown = new AbortController();
  const run = (runner: AgentRunner) => deliverAgent(a, shutdown.signal, runner);
  return { a, b, action, hook, rule, create, file, jobs, shutdown, run };
}

test('offline pipeline gates dependencies, recovers from failure and waits for human sign-off', async () => {
  const steps = await pipeline();
  assert.equal(steps.length, 4);
  assert.match(steps.at(-1)!, /Human decision/);
});

test('opt-in handoff queues an independent read-only review but never accepts it', async () => {
  const steps = await pipeline(true);
  assert.match(steps[2], /Automatic review queued/);
  assert.match(steps[3], /Human decision/);
});

test('handoff pins a noncompleted review role and requires a real saved change', async t => {
  const { a, hook, action, file, run, jobs } = await setup(t);
  const policy = { ...action, role: 'working', reviewStatus: 'check' };
  for (const bad of [{ role: 'review' }, { tools: ['read'] }, { reviewStatus: true }]) {
    assert.equal(parseRule({ ...hook, action: { ...policy, ...bad } }), undefined);
  }
  const raw = { ...hook, action: policy };
  const project = projects(a)[0];
  const configure = (review: string, completed = ['done']) => {
    const edit = settings(a, project);
    saveSettings(a, edit, { ...edit.config, hooks: [raw],
      statuses: [...edit.config.statuses.filter(s => s.id !== 'check'), { id: 'check', label: 'Check' }],
      workflow: { ...edit.config.workflow!, review, completed } });
  };
  setTrust(a, project.id, parseRule(raw)!, true);
  for (const scenario of ['wrong', 'completed', 'drift', 'unchanged', 'conflict', 'success']) {
    configure(scenario === 'wrong' ? 'review' : 'check', scenario === 'completed' ? ['done', 'check'] : ['done']);
    const { id } = createTask(a, 'PL', { name: scenario, status: 'inprogress', ready: true }, actor);
    let started = false;
    await run(async ({ files }) => {
      started = true;
      files.edit('sample.txt', scenario === 'unchanged' ? files.read('sample.txt') : 'replacement');
      if (scenario === 'conflict') writeFileSync(file, 'external');
      if (scenario === 'drift') configure('review');
      return 'Report';
    });
    assert.equal(started, !['wrong', 'completed'].includes(scenario), scenario);
    const success = scenario === 'success';
    assert.equal(getTask(a, id).status, success ? 'check' : 'inprogress', scenario);
    assert.equal(readFileSync(file, 'utf8'), success ? 'replacement' : scenario === 'conflict' ? 'external' : 'original');
    const moves = a.db.prepare("SELECT source,parent_event_id FROM events WHERE taskid=? AND type='places:task.status_changed'").all(id);
    assert.equal(moves.length, Number(success));
    if (success) {
      assert.equal(moves[0].source, 'agent');
      assert.equal(moves[0].parent_event_id, jobs().at(-1)!.event_id);
    }
  }
});

test('real SDK creates isolated, in-memory sessions with exact tool policy without a model request', async t => {
  const { a, action, create, shutdown } = await setup(t);
  const runtime = await ModelRuntime.create({ authPath: join(a.home, 'auth.json'), modelsPath: null,
    modelsStorePath: join(a.home, 'models'), refreshOnCreate: false, allowModelNetwork: false });
  const task = getTask(a, create());
  const ids = new Set<string>();
  for (const policy of [action, { ...action, workspace: undefined, files: undefined, tools: [] }]) {
    const session = await agentSession({ action: policy, task, signal: shutdown.signal, files: agentFiles(policy), progress() {} }, runtime);
    try {
      ids.add(session.sessionId);
      assert.deepEqual(session.getActiveToolNames().sort(), policy.tools.map(tool => `ticket_${tool}`).sort());
      assert.equal(session.messages.length, 0);
      assert.equal(session.sessionFile, undefined);
    } finally { session.dispose(); }
  }
  assert.equal(ids.size, 2);
});

test('offline SDK loop uses only scripted responses, stages edits, and stops before exceeding its turn budget', async t => {
  const { a, create, file, run, jobs } = await setup(t);
  for (const limit of [1, 2]) {
    create();
    const runtime = await ModelRuntime.create({ authPath: join(a.home, 'auth.json'), modelsPath: null,
      modelsStorePath: join(a.home, 'models'), refreshOnCreate: false, allowModelNetwork: false });
    runtime.hasConfiguredAuth = () => true;
    let calls = 0;
    runtime.streamSimple = () => {
      const stream = createAssistantMessageEventStream();
      const message = ++calls === 1 ? fauxAssistantMessage(fauxToolCall('ticket_edit', { file: 'sample.txt', text: 'staged' }),
        { stopReason: 'toolUse' }) : fauxAssistantMessage('Changed sample.txt');
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: calls === 1 ? 'toolUse' : 'stop', message });
      stream.end();
      return stream;
    };
    await run(request => runSession({ ...request, action: { ...request.action, maxTurns: limit } }, runtime));
    assert.equal(calls, limit);
    assert.equal(jobs().at(-1)?.state, limit === 1 ? 'failed' : 'completed');
    assert.equal(readFileSync(file, 'utf8'), limit === 1 ? 'original' : 'staged');
  }
});

test('agent policy rejects unscoped tools, unbounded runs and traversal; writes require unchanged approved files', async t => {
  const { action, hook, file } = await setup(t);
  const example = JSON.parse(readFileSync(new URL('../examples/review-agent.json', import.meta.url), 'utf8'));
  assert.equal(parseRule(example), undefined);
  assert.equal(parseRule({ ...example, enabled: true })?.action.type, 'agent');
  for (const patch of [{ tools: ['bash'] }, { workspace: undefined }, { workspace: '.' }, { files: ['../secret'] },
    { files: ['D:/outside'] }, { files: ['.git/config'] }, { maxTurns: 0 }, { timeoutMs: 99999999 }, { model: '' }]) {
    assert.equal(parseRule({ ...hook, action: { ...action, ...patch } }), undefined);
  }
  const files = agentFiles(action);
  assert.throws(() => files.read('../private'));
  assert.throws(() => files.edit('another.txt', 'bad'));
  files.edit('sample.txt', 'new');
  writeFileSync(file, 'human edit');
  assert.throws(() => files.commit(), /changed/);
  assert.equal(readFileSync(file, 'utf8'), 'human edit');
});

test('one worker at a time; private claims, heartbeats, progress, final report and release', async t => {
  const { a, b, create, file, jobs, run, shutdown } = await setup(t);
  t.mock.timers.enable({ apis: ['Date','setInterval'], now: Date.now() });
  const id = create(); create();
  const pending = Promise.withResolvers<string>();
  const worker = run(async ({ files, progress }) => {
    files.edit('sample.txt', 'replacement');
    progress(3, 2);
    return pending.promise;
  });
  assert.ok(currentClaim(b, id));
  assert.equal(claimNext(b, 'PL', actor, { taskId: id }), null);
  await deliverAgent(b, shutdown.signal, async () => 'wrong');
  assert.deepEqual(jobs().map(j => j.state), ['running','pending']);
  assert.equal(readFileSync(file, 'utf8'), 'original');
  for (let i = 0; i < 30; i++) t.mock.timers.tick(10000);
  assert.ok(currentClaim(b, id));
  assert.match(String(listComments(b, id).at(-1)?.body), /3 turns/);
  const progress = jobDetails(b, 1, 1).history[0];
  assert.equal(progress.type, 'places:agent.progress');
  assert.equal(progress.turns, 3);
  assert.equal(progress.tools, 2);
  pending.resolve('Reviewed changes.');
  await worker;
  assert.equal(readFileSync(file, 'utf8'), 'replacement');
  assert.equal(currentClaim(a, id), undefined);
  assert.match(String(listComments(a, id).at(-1)?.body), /Reviewed changes/);
  assert.equal(jobs()[0].state, 'completed');
  const events = readEvents(a, 0);
  assert.deepEqual(events.filter(e => e.type.startsWith('places:agent.')).map(e => e.type),
    ['places:agent.started','places:agent.progress','places:agent.completed']);
  assert.doesNotMatch(JSON.stringify(events), /"token"/);
});

test('unready, stale and already claimed tickets never launch; provider errors are redacted', async t => {
  const { a, b, run, create, jobs } = await setup(t);
  create(false);
  const stale = create();
  updateTask(b, stale, 1, { name: 'Newer' }, actor);
  const taken = create();
  claimNext(b, 'PL', actor, { taskId: taken });
  const failed = create();
  let calls = 0;
  for (let i = 0; i < 4; i++) await run(async () => { calls++; throw new Error('private error'); });
  assert.equal(calls, 1);
  assert.deepEqual(jobs().map(j => j.state), ['canceled','canceled','canceled','failed']);
  assert.equal(currentClaim(a, taken)?.owner, 'user');
  assert.equal(currentClaim(a, failed), undefined);
  assert.doesNotMatch(JSON.stringify([jobs(), readEvents(a, 0)]), /private error/);
});

test('cross-session cancellation and revoked trust discard staged changes and release claims', async t => {
  const { a, b, run, create, jobs, file, rule } = await setup(t);
  for (const cancel of [true, false]) {
    const id = create();
    const worker = run(async ({ files }) => {
      files.edit('sample.txt', 'bad');
      return new Promise<string>(() => {});
    });
    if (cancel) controlJob(b, 1, 1, 'cancel', actor);
    else {
      setTrust(b, 1, rule, false);
      setTrust(b, 1, rule, true); // Re-approval must not undo the stop request.
    }
    await worker;
    assert.equal(currentClaim(a, id), undefined);
    assert.equal(jobs().at(-1)?.state, 'canceled');
    assert.equal(readFileSync(file, 'utf8'), 'original');
  }
});

test('timeout and runtime shutdown signal the worker and discard staged writes', async t => {
  const { a, create, file, run, jobs, hook, shutdown } = await setup(t);
  const edit = settings(a, projects(a)[0]);
  const short = { ...hook, action: { ...hook.action, timeoutMs: 1000 } };
  saveSettings(a, edit, { ...edit.config, hooks: [short] });
  setTrust(a, 1, parseRule(short)!, true);
  for (const close of [false, true]) {
    const id = create();
    let interrupted = false;
    const worker = run(async ({ files, signal }) => {
      files.edit('sample.txt', 'bad');
      signal.addEventListener('abort', () => { interrupted = true; });
      return new Promise<string>(() => {});
    });
    if (close) shutdown.abort();
    await worker;
    assert.equal(interrupted, true);
    assert.equal(currentClaim(a, id), undefined);
    assert.equal(jobs().at(-1)?.state, close ? 'canceled' : 'failed');
    assert.equal(readFileSync(file, 'utf8'), 'original');
  }
});

test('expired agent jobs are ambiguous and a stale completion cannot overwrite files or a new claim', async t => {
  const { a, b, run, create, jobs, file } = await setup(t);
  const id = create();
  const result = Promise.withResolvers<string>();
  const worker = run(async ({ files }) => { files.edit('sample.txt', 'bad'); return result.promise; });
  a.db.exec('UPDATE hook_runs SET lease_until=0');
  reserveNotification(b);
  assert.equal(jobs()[0].state, 'ambiguous');
  assert.ok(claimNext(b, 'PL', actor, { taskId: id }));
  result.resolve('done');
  await assert.rejects(worker, /lease/);
  assert.equal(currentClaim(a, id)?.owner, 'user');
  assert.equal(readFileSync(file, 'utf8'), 'original');
});
