import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createProject, createTask } from '../../src/core.ts';
import { openStore } from '../../src/database.ts';
import { projects } from '../../src/projects.ts';
import { saveSettings, settings } from '../../src/settings.ts';
import { once } from 'node:events';
import { receiver } from '../../examples/webhook-receiver.mjs';
import { startPi } from './rex.mjs';

test('three real Pi sessions observe one move each, one runtime handles the durable notification', async t => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'places-shared-'));
  const store = await openStore(sharedHome);
  const origin = { actor: 'seed', source: 'test' };
  try {
    createProject(store, { key: 'RX', name: 'Shared' }, origin);
    const edit = settings(store, projects(store)[0]);
    saveSettings(store, edit, { ...edit.config, hooks: [{ id: 'to-todo', enabled: true, event: 'places:task.status_changed',
      when: { to: 'todo' }, action: { type: 'notify' } }] });
    const global = settings(store);
    saveSettings(store, global, global.config, true);
    createTask(store, 'RX', { name: 'Shared task' }, origin);
    const instances = Array.from({ length: 3 }, () => startPi(t, {
      extension: resolve('.'), probe: resolve('tests/e2e/event-probe.ts'), sharedHome,
    }));
    await Promise.all(instances.map(pi => pi.waitFor('bridge ready', frame => frame.includes('m:0/none h:0/none c:0') && frame.includes('◆ No project'))));
    const [first] = instances;
    first.send('/places');
    first.key('enter');
    await first.waitFor('project list', frame => frame.includes('RX · Shared'));
    first.key('enter');
    await first.waitFor('board', frame => frame.includes('Shared task'));
    first.key('space', 'right', 'space', 'escape');
    const frames = await Promise.all(instances.map((pi, i) => pi.waitFor('one move and one outcome',
      frame => frame.includes(`m:1/${i === 0 ? 'local' : 'remote'} h:1/`) && frame.includes(' c:0'))));
    assert.equal(frames.filter(s => s.includes('h:1/local')).length, 1);
    const rows = store.db.prepare('SELECT state,attempts FROM hook_runs').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'completed');
    assert.equal(rows[0].attempts, 1);

    const next = settings(store, projects(store)[0]);
    saveSettings(store, next, { ...next.config, hooks: [{ id: 'local-demo', enabled: true, event: 'places:task.created',
      action: { type: 'command', executable: process.execPath, args: [resolve('examples/record-event.mjs')] } }] });
    first.send('/places settings');
    first.key('enter');
    await first.waitFor('project settings', s => s.includes('Project details'));
    first.key(...Array(next.config.statuses.length + 6).fill('down'));
    await first.waitFor('untrusted command', s => s.includes('› command · local-demo · on · needs approval'));
    first.key('enter');
    await first.waitFor('review', s => s.includes('Review command'));
    first.key('tab');
    first.send('TRUST');
    first.key('ctrl+s');
    await first.waitFor('approval', s => s.includes('Definition approved'));
    createTask(store, 'RX', { name: 'Demo' }, origin);
    await first.waitFor('command execution', () => store.db.prepare("SELECT state FROM hook_runs WHERE action='command'").get()?.state === 'completed');
    const output = readFileSync(join(sharedHome, 'hooks', 'demo-events.jsonl'), 'utf8');
    assert.equal(JSON.parse(output).task, 'RX-2');
  } finally {
    store.db.close();
    t.after(() => rmSync(sharedHome, { recursive: true, force: true, maxRetries: 8 }));
  }
});

test('rule editor, dry runs, job details, approval gates and loopback delivery in Pi' , async t => {
  const received = [];
  const server = receiver(event => received.push(event));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const pi = startPi(t, { extension: resolve('.') });
  const store = await openStore(pi.home);
  const actor = { actor: 'seed', source: 'test' };
  try {
    createProject(store, { key: 'WH', name: 'Webhook demo' }, actor);
    const edit = settings(store, projects(store)[0]);
    saveSettings(store, edit, { ...edit.config, hooks: [{ id: 'local-only', enabled: true, event: 'places:task.created',
      action: { type: 'webhook', url: `http://127.0.0.1:${server.address().port}/events` } }] });
    const global = settings(store);
    saveSettings(store, global, global.config, true);
    createTask(store, 'WH', { name: 'Before approval' }, actor);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM hook_runs').get().n, 0);
    await pi.waitFor('ready', s => s.includes('◆ No project'));
    pi.send('/places');
    pi.key('enter');
    await pi.waitFor('project', s => s.includes('WH · Webhook demo'));
    pi.key('enter');
    await pi.waitFor('board', s => s.includes('Before approval'));
    pi.key('shift+tab');
    await pi.waitFor('project settings', s => s.includes('Project details'));
    pi.key(...Array(edit.config.statuses.length + 6).fill('down'), 'p');
    await pi.waitFor('preview with approval missing', s => s.includes('1 match / 1 recent') && s.includes('Approval: required') && s.includes('WH-1'));
    assert.equal(received.length, 0);
    pi.key('escape', 'enter');
    await pi.waitFor('data warning', s => s.includes('Review webhook · sends full event data'));
    pi.key('tab');
    pi.send('TRUST');
    pi.key('ctrl+s');
    await pi.waitFor('approved', s => s.includes('Definition approved'));
    createTask(store, 'WH', { name: 'After approval' }, actor);
    await pi.waitFor('delivery', () => store.db.prepare('SELECT state FROM hook_runs').get()?.state === 'completed');
    assert.equal(received.length, 1);
    assert.equal(received[0].ticket, 'WH-2');
    assert.equal(received[0].key, `places:${received[0].id}:local-only`);

    pi.key('e');
    await pi.waitFor('rule editor', s => s.includes('Edit automation rule'));
    pi.key('ctrl+p');
    await pi.waitFor('draft preview', s => s.includes('2 matches / 2 recent') && s.includes('Approval: approved'));
    pi.key('escape');
    await pi.waitFor('return to draft', s => s.includes('Edit automation rule'));
    pi.key('escape', 'shift+tab', 'j', 'p');
    await pi.waitFor('job details', s => s.includes('Job #1 · completed') && s.includes('WH-2') && s.includes('hook.completed'));
    assert.equal(received.length, 1);
    pi.key('escape', 'tab', 'n');
    await pi.waitFor('new rule', s => s.includes('New automation rule'));
    pi.key('ctrl+p');
    await pi.waitFor('disabled draft', s => s.includes('Dry run · new-rule') && s.includes('Rule: off'));
    assert.equal(settings(store, projects(store)[0]).config.hooks.length, 1);
    pi.key('escape', 'ctrl+s');
    await pi.waitFor('saved disabled', s => s.includes('Notify · new-rule · off'));
    pi.key('t', 'y');
    await pi.waitFor('enabled', s => s.includes('Notify · new-rule · on'));
    pi.key('d', 'y', 'up');
    await pi.waitFor('removed', s => s.includes('› webhook · local-only') && !s.includes('Notify · new-rule'));
    assert.equal(settings(store, projects(store)[0]).config.hooks.length, 1);

    // Exercise the cost warning and revocation, never submit a model turn.
    copyFileSync(resolve('examples/review-prompt.md'), join(pi.home, 'prompts', 'review.md'));
    const next = settings(store, projects(store)[0]);
    saveSettings(store, next, { ...next.config, hooks: [{ id: 'review', enabled: true, event: 'places:task.status_changed',
      when: { to: 'review' }, action: { type: 'prompt', template: 'review.md' } }] });
    pi.key('r');
    await pi.waitFor('prompt approval row', s => s.includes('› prompt · review · on · needs approval'));
    pi.key('enter');
    await pi.waitFor('model cost warning', s => s.includes('Review prompt · may spend tokens and run tools'));
    writeFileSync(join(pi.home, 'prompts', 'review.md'), 'Changed during review');
    pi.key('tab');
    pi.send('TRUST');
    pi.key('ctrl+s');
    await pi.waitFor('reject stale approval', s => s.includes('Rule or template changed'));
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM hook_trust WHERE hook_id='review'").get().n, 0);
    pi.key('escape', 'y', 'r', 'enter');
    await pi.waitFor('fresh prompt review', s => s.includes('Changed during review'));
    pi.key('tab');
    pi.send('TRUST');
    pi.key('ctrl+s');
    await pi.waitFor('prompt trusted', s => s.includes('prompt · review · on · trusted'));
    pi.key('enter', 'y');
    await pi.waitFor('revoked', s => s.includes('Trust revoked'));
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM hook_trust WHERE hook_id='review'").get().n, 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM hook_runs WHERE action='prompt'").get().n, 0);

    // Only an unready ticket: the agent must stop at the claim gate, before SDK startup.
    const agent = settings(store, projects(store)[0]);
    saveSettings(store, agent, { ...agent.config, hooks: [{ id: 'offline', enabled: true, event: 'places:task.created',
      action: { type: 'agent', role: 'available', provider: 'offline', model: 'unavailable', tools: [],
        maxTurns: 1, timeoutMs: 1000, instruction: 'Test only' } }] });
    pi.key('r');
    await pi.waitFor('agent approval row', s => s.includes('› agent · offline · on · needs approval'));
    pi.key('enter');
    await pi.waitFor('agent cost warning', s => s.includes('Background agent · spends tokens and may edit files'));
    pi.key('tab');
    pi.send('TRUST');
    pi.key('ctrl+s');
    await pi.waitFor('agent trusted', s => s.includes('agent · offline · on · trusted'));
    createTask(store, 'WH', { name: 'Unready', ready: false, status: 'todo' }, actor);
    await pi.waitFor('agent claim gate', () => store.db.prepare("SELECT state FROM hook_runs WHERE action='agent'").get()?.state === 'canceled');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM claims').get().n, 0);

    const malformed = settings(store);
    malformed.root.automation.enabled = 'false';
    writeFileSync(malformed.file, JSON.stringify(malformed.root));
    pi.key('g', 'down', 'enter');
    await pi.waitFor('string false is off', s => s.includes('Automation enabled: false'));
    pi.key('ctrl+s');
    await pi.waitFor('preferences saved', s => s.includes('Settings saved') && s.includes('Global defaults'));
    assert.equal(settings(store).root.automation.enabled, false);
  } finally { store.db.close(); }
});
