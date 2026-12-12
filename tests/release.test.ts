import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startBridge } from '../src/bridge.ts';
import { createProject, createTask } from '../src/core.ts';
import { openStore } from '../src/database.ts';
import { type DeliveredEvent } from '../src/events.ts';
import { jobHistory, setTrust } from '../src/jobs.ts';
import { projects } from '../src/projects.ts';
import { parseRule } from '../src/rules.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { listComments, updateTask } from '../src/tickets.ts';

test('automation guide examples and partial definitions pass the actual rule parser', t => {
  const home = mkdtempSync(join(tmpdir(), 'places-guide-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(home, 'prompts'));
  copyFileSync(resolve('examples/review-prompt.md'), join(home, 'prompts', 'review.md'));
  const guide = readFileSync(resolve('docs/automation.md'), 'utf8');
  const snippets = Array.from(guide.matchAll(/```json\r?\n([\s\S]*?)```/g), match => JSON.parse(match[1]));
  assert.equal(snippets.length, 8);
  const [notifications, filters, command, powershell, prompt, markdown, access, webhook] = snippets;
  const [notify] = notifications.hooks;
  const agent = JSON.parse(readFileSync(resolve('examples/review-agent.json'), 'utf8'));
  // Adapt the guide's Windows paths on hosts with another path syntax.
  if (process.platform !== 'win32') {
    command.action.executable = process.execPath;
    powershell.executable = '/usr/bin/pwsh';
    access.workspace = home;
  }
  for (const raw of [notify, { ...notify, when: filters }, command, { ...command, action: powershell },
    prompt, { ...prompt, action: markdown }, { ...agent, action: { ...agent.action, ...access } }, webhook]) {
    assert.ok(parseRule({ ...raw, enabled: true }, home), `Invalid example: ${raw.id}`);
  }
});

test('one project, three bridges: manual first, then one delivery per approved automation path', async t => {
  const home = mkdtempSync(join(tmpdir(), 'places-release-'));
  const previous = process.env.PLACES_HOME;
  process.env.PLACES_HOME = home;
  const bridges: Awaited<ReturnType<typeof startBridge>>[] = [];
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(String(req.headers['idempotency-key']));
    req.resume();
    res.writeHead(204).end();
  });
  const store = await openStore(home, 'one');
  t.after(async () => {
    await Promise.all(bridges.map(b => b.close()));
    server.close(); server.closeAllConnections();
    store.db.close();
    if (previous === undefined) delete process.env.PLACES_HOME;
    else process.env.PLACES_HOME = previous;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const actor = { actor: 'user', source: 'ui', sessionId: 'session-one' };
  createProject(store, { key: 'REL', name: 'Release check' }, actor);
  const project = projects(store)[0];
  const edit = settings(store, project);
  const hooks = [
    { type: 'notify' },
    { type: 'command', executable: process.execPath, args: [resolve('examples/record-event.mjs')] },
    { type: 'webhook', url: `http://127.0.0.1:${address.port}/events` },
    { type: 'prompt', text: 'Inspect {{ticket}}' },
    { type: 'agent', role: 'review', tools: [], provider: 'offline', model: 'stub', instruction: 'Review', maxTurns: 1, timeoutMs: 5000 },
  ].map(action => ({ id: action.type, enabled: true, event: 'places:task.status_changed', when: { to: 'review' }, action }));
  saveSettings(store, edit, { ...edit.config, hooks });
  const move = () => {
    const { id } = createTask(store, 'REL', { name: 'Synthetic data', ready: true }, actor);
    return updateTask(store, id, 1, { status: 'review' }, actor);
  };
  move();
  assert.deepEqual(jobHistory(store, project.id), []);
  for (const hook of hooks) {
    const rule = parseRule(hook, home);
    assert.ok(rule);
    if (hook.id !== 'notify') setTrust(store, project.id, rule, true);
  }
  move(); // Even approved actions require explicit global enablement.
  assert.deepEqual(jobHistory(store, project.id), []);
  const global = settings(store);
  saveSettings(store, global, global.config, true);
  const moves: DeliveredEvent[] = [], errors: unknown[] = [];
  const notices: string[] = [], prompts: string[] = [], reviews: string[] = [];
  for (const runtime of ['two','three','one']) {
    bridges.push(await startBridge(runtime, {
      emit: event => { if (event.type === 'places:task.status_changed') moves.push(event); },
      report: error => errors.push(error), notify: message => notices.push(message),
      prompt: { sessionId: () => `session-${runtime}`, hasModel: () => true, isIdle: () => true,
        send: text => prompts.push(`${runtime}:${text}`) },
      agent: async ({ task }) => { reviews.push(task.key); return 'Offline review'; },
    }));
  }
  const ticket = move();
  const poll = () => Promise.all(bridges.map(b => b.poll()));
  await poll();
  const deadline = Date.now() + 5000;
  while (jobHistory(store, project.id).some(job => job.state !== 'completed') && Date.now() < deadline) await delay(20);
  await poll();
  assert.deepEqual(errors, []);
  assert.deepEqual(moves.map(e => e.delivery).sort(), ['local','remote','remote']);
  assert.equal(new Set(moves.map(e => e.id)).size, 1);
  assert.equal(notices.length, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^one:.*\n[^]*Inspect REL-3$/);
  assert.deepEqual(reviews, ['REL-3']);
  assert.match(String(listComments(store, ticket.id).at(-1)?.body), /Offline review/);
  const key = `places:${moves[0].id}:`;
  assert.deepEqual(requests, [key + 'webhook']);
  assert.equal(JSON.parse(readFileSync(join(home, 'hooks', 'demo-events.jsonl'), 'utf8')).key, key + 'command');
  const jobs = jobHistory(store, project.id);
  assert.equal(jobs.length, 5);
  assert.ok(jobs.every(job => job.state === 'completed' && job.attempts === 1));
});
