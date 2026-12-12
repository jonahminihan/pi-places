// Run with Node 26. Uses a unique temporary home, the real queue and scripted
// workers. It never imports the SDK runner, launches Pi or contacts a provider.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProject, createTask } from '../src/core.ts';
import { currentClaim } from '../src/claims.ts';
import { openStore } from '../src/database.ts';
import { changeDependency } from '../src/dependencies.ts';
import { controlJob, deliverAgent, jobHistory, setTrust } from '../src/jobs.ts';
import { projects } from '../src/projects.ts';
import { parseRule } from '../src/rules.ts';
import { saveSettings, settings } from '../src/settings.ts';
import { getTask, listComments, updateTask } from '../src/tickets.ts';

export async function pipeline(autoReview = false) {
  const root = mkdtempSync(join(tmpdir(), 'places-pipeline-'));
  const store = await openStore(join(root, 'home'), 'offline-demo');
  try {
    mkdirSync(join(root, 'workspace'));
    const workspace = realpathSync.native(join(root, 'workspace'));
    const note = join(workspace, 'note.md');
    writeFileSync(note, 'Draft');
    const user = { actor: 'user', source: 'ui', sessionId: 'demo' };
    createProject(store, { key: 'DEMO', name: 'Release notes' }, user);
    const project = projects(store)[0];
    const edit = settings(store, project);
    const hooks = JSON.parse(readFileSync(new URL('pipeline.json', import.meta.url), 'utf8'));
    if (autoReview) {
      hooks[0].action.reviewStatus = 'review';
      hooks[1].when.source = 'agent';
    }
    for (const hook of hooks) {
      assert.equal(hook.enabled, false);
      hook.action.workspace = workspace;
      hook.enabled = true;
      const rule = parseRule(hook, store.home);
      assert.ok(rule && rule.action.type === 'agent');
      // Only the disposable demo DB, never a user's home. Real approvals use Settings.
      setTrust(store, project.id, rule, true);
    }
    saveSettings(store, edit, { ...edit.config, hooks });
    const global = settings(store);
    saveSettings(store, global, global.config, true);
    const prerequisite = createTask(store, 'DEMO', { name: 'Confirm scope' }, user);
    const ticket = createTask(store, 'DEMO', { name: 'Document offline mode', ready: true,
      description: 'Mention that the board works offline.', properties: { recipe: 'note' } }, user);
    const move = (id: number, status: string) => updateTask(store, id, getTask(store, id).version, { status }, user);
    const latest = () => jobHistory(store, project.id)[0];
    const signal = new AbortController().signal;
    changeDependency(store, ticket.id, prerequisite.id, 'add', user);
    move(ticket.id, 'inprogress');
    let launched = false;
    await deliverAgent(store, signal, async () => { launched = true; return 'Unexpected start'; });
    assert.equal(launched, false);
    assert.equal(latest().state, 'canceled');
    const steps = ['Dependency gate: no worker started.'];

    // Resolving a dependency does not replay the canceled event. Deliberately
    // re-enter the working column to request a new run.
    move(prerequisite.id, 'done');
    move(ticket.id, 'todo');
    move(ticket.id, 'inprogress');
    await deliverAgent(store, signal, async ({ files }) => {
      files.edit('note.md', 'Partial output');
      throw new Error('Simulated failure');
    });
    assert.equal(latest().state, 'failed');
    assert.equal(readFileSync(note, 'utf8'), 'Draft');
    assert.equal(currentClaim(store, ticket.id), undefined);
    steps.push('Failure: staged edit discarded and claim released.');

    // Simulate a human checking the workspace and confirming Retry in Activity.
    controlJob(store, project.id, Number(latest().id), 'retry', user);
    await deliverAgent(store, signal, async ({ files }) => {
      files.edit('note.md', 'The board works offline.');
      return 'Added an offline-mode note. Please check the wording.';
    });
    const implementation = jobHistory(store, project.id).find(j => j.hook_id === 'implement-note' && j.state === 'completed');
    assert.equal(implementation?.attempts, 2);
    assert.equal(currentClaim(store, ticket.id), undefined);
    if (autoReview) {
      assert.equal(getTask(store, ticket.id).status, 'review');
      steps.push('Manual retry: implementation saved. Automatic review queued.');
    } else {
      assert.equal(getTask(store, ticket.id).status, 'inprogress');
      steps.push('Manual retry: implementation saved. Awaiting review handoff.');
      move(ticket.id, 'review');
    }
    assert.equal(latest().hook_id, 'review-note');
    assert.equal(latest().state, 'pending');
    await deliverAgent(store, signal, async ({ files }) => {
      assert.equal(files.read('note.md'), 'The board works offline.');
      assert.throws(() => files.edit('note.md', 'Not permitted'));
      return 'Independent review: matches the requested wording.';
    });
    assert.equal(latest().state, 'completed');
    assert.match(String(listComments(store, ticket.id).at(-1)?.body), /Independent review/);
    assert.equal(currentClaim(store, ticket.id), undefined);
    assert.equal(getTask(store, ticket.id).status, 'review');
    steps.push('Read-only review posted. Human decision required before Done.');
    return steps;
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) console.log((await pipeline(process.argv.includes('--auto-review'))).join('\n'));
