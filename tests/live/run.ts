// Deliberately not a *.test.ts file. No imports of this entry point in offline suites.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { runSession } from '../../src/agent-sdk.ts';
import { currentClaim } from '../../src/claims.ts';
import { createProject, createTask } from '../../src/core.ts';
import { openStore, type Store } from '../../src/database.ts';
import { deliverAgent, deliverPrompt, jobHistory, setTrust } from '../../src/jobs.ts';
import { projects } from '../../src/projects.ts';
import { parseRule } from '../../src/rules.ts';
import { saveSettings, settings } from '../../src/settings.ts';
import { getTask, listComments, taskHistory } from '../../src/tickets.ts';
import { registerPlacesTools } from '../../src/tools.ts';

const provider = 'openai', model = 'gpt-6-luna';
const origin = { actor: 'user', source: 'ui', sessionId: 'demo' };
const budget = { skill: 14, prompts: 2, background: 10 };
const total = budget.skill + budget.prompts + budget.background;
let requests = 0;
async function runtime(limit: number) {
  const r = await ModelRuntime.create({ allowModelNetwork: false });
  const check = () => {
    if (!r.isUsingSubscription(provider) || r.getRegisteredProviderConfig(provider) || process.env.OPENAI_API_KEY)
      throw new Error('Requires Pi ChatGPT subscription login with no OpenAI API key or provider override');
  };
  check();
  const stream = r.streamSimple.bind(r);
  r.streamSimple = (m, context, options) => {
    check();
    if (m.id !== model || m.provider !== provider || requests >= total || limit-- <= 0) throw new Error('Live model or request budget exceeded');
    requests++;
    const response = stream(m, context, { ...options, maxRetries: 0, maxTokens: 1500 });
    void response.result().then(message => {
      if (message.stopReason === 'error') console.error('Provider error:', message.errorMessage?.match(/model_not_found|usage_limit_reached|rate_limit_exceeded|invalid_request_error/)?.[0] ?? 'Check Pi subscription and model access');
    });
    return response;
  };
  return r;
}

async function interactive(cwd: string, skill: boolean) {
  const modelRuntime = await runtime(skill ? budget.skill : budget.prompts);
  const selected = modelRuntime.getModel(provider, model);
  assert.ok(selected, 'Subscription model unavailable');
  const agentDir = join(cwd, 'pi');
  const skillDir = join(cwd, 'skills', 'places-work');
  if (skill) {
    mkdirSync(skillDir, { recursive: true });
    copyFileSync(new URL('../../skills/places-work/SKILL.md', import.meta.url), join(skillDir, 'SKILL.md'));
  }
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    additionalSkillPaths: skill ? [skillDir] : [], systemPrompt: 'Follow the user request. Use only the provided tools. Keep reports concise.',
    extensionFactories: skill ? [pi => registerPlacesTools(pi, { runtimeId: 'live', selected: () => undefined, select() {}, footer() {} })] : [] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getSkills().skills.map(s => s.name), skill ? ['places-work'] : []);
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, modelRuntime, model: selected,
    thinkingLevel: 'off', noTools: 'builtin', settingsManager, sessionManager: SessionManager.inMemory(cwd) });
  await session.bindExtensions({});
  const tools = session.getActiveToolNames();
  assert.equal(tools.length, skill ? 11 : 0);
  assert.ok(tools.every(name => name.startsWith('places_')));
  return session;
}

function enable(store: Store, action: Record<string, unknown>) {
  const edit = settings(store, projects(store)[0]);
  const hook = { id: 'demo', enabled: true, event: 'places:task.created', action };
  const rule = parseRule(hook, store.home);
  assert.ok(rule);
  saveSettings(store, edit, { ...edit.config, hooks: [hook] });
  setTrust(store, 1, rule, true);
  const global = settings(store);
  saveSettings(store, global, global.config, true);
}

async function skill(store: Store, cwd: string) {
  const task = createTask(store, 'DEMO', { name: 'Draft release note', status: 'todo', ready: true,
    description: 'Write a one-sentence release note in a ticket comment stating that the board works offline. No file changes.' }, origin);
  const session = await interactive(cwd, true);
  try {
    session.subscribe(e => {
      if (e.type === 'tool_execution_start') console.log('Tool:', e.toolName);
      if (e.type === 'tool_execution_end' && e.isError) console.error('Tool failure:', e.toolName);
    });
    await session.prompt('/skill:places-work Work DEMO-1 only in project DEMO. Ticket-only task, no files. Use places_project get DEMO, places_task_get DEMO-1 and places_history comments in one turn. Acquire key DEMO-1 with role available. Omit all unused parameters. Group independent calls in the same turn; finish within 14 turns. After moving to working, post a milestone comment containing the draft. Verify it by reading comments back. Post a separate closing summary, hand off to review and release your claim. Use requireClaim:true on every worker write.');
    console.log('Final:', JSON.stringify(session.getLastAssistantText()?.slice(0, 400)));
    const history = taskHistory(store, task.id).filter(e => e.source === 'tool');
    const notes = listComments(store, task.id);
    console.log('Tool events:', history.map(e => e.type).join(', '), 'Comments:', notes.length);
    assert.equal(getTask(store, task.id).status, 'review');
    assert.equal(currentClaim(store, task.id), undefined);
    assert.deepEqual(history.filter(e => e.type === 'places:task.status_changed').map(e => e.changes.after.status), ['inprogress', 'review']);
    assert.ok(history.some(e => e.type === 'places:claim.acquired') && history.some(e => e.type === 'places:claim.released'));
    assert.ok(notes.length >= 2);
    assert.match(String(notes[0].body), /offline/i);
    assert.match(String(notes.at(-1)?.body), /review/i);
    assert.match(session.getLastAssistantText() ?? '', /DEMO-1/i);
  } finally { session.dispose(); }
}

async function prompts(store: Store, cwd: string) {
  const session = await interactive(cwd, false);
  try {
    enable(store, { type: 'prompt', text: 'Reply only with the exact ticket key {{ticket}}.' });
    const calls: Promise<void>[] = [], routes: string[] = [];
    const submit = () => {
      createTask(store, 'DEMO', { name: 'Prompt routing' }, { ...origin, sessionId: session.sessionId });
      deliverPrompt(store, { sessionId: () => session.sessionId, hasModel: () => !!session.model, isIdle: () => !session.isStreaming,
        send(text, options) {
          routes.push(options.deliverAs ?? 'idle');
          calls.push(session.sendUserMessage(text, options));
        } });
    };
    session.subscribe(e => {
      if (e.type === 'message_start' && e.message.role === 'assistant' && routes.length === 1) submit();
    });
    submit();
    await calls[0];
    await Promise.all(calls);
    assert.deepEqual(routes, ['idle', 'followUp']);
    const replies = session.messages.filter(m => m.role === 'assistant').map(m => m.content.map(c => c.type === 'text' ? c.text : '').join('').trim());
    assert.deepEqual(replies, ['DEMO-1', 'DEMO-2']);
    assert.deepEqual(jobHistory(store, 1).map(j => j.state), ['completed', 'completed']);
  } finally { session.dispose(); }
}

async function background(store: Store, cwd: string) {
  const file = join(cwd, 'note.md');
  writeFileSync(file, 'Draft');
  enable(store, { type: 'agent', role: 'working', provider, model, reviewStatus: 'review', maxTurns: budget.background, timeoutMs: 120000,
    tools: ['read', 'edit'], workspace: cwd, files: ['note.md'], instruction: 'Read note.md, replace its draft with exactly the requested sentence using ticket_edit and report the staged change.' });
  const task = createTask(store, 'DEMO', { name: 'Release note', description: 'The board works offline.', status: 'inprogress', ready: true }, origin);
  const r = await runtime(budget.background);
  await deliverAgent(store, new AbortController().signal, request => runSession(request, r));
  const [job] = jobHistory(store, 1);
  assert.equal(job.state, 'completed', String(job.outcome));
  assert.equal(readFileSync(file, 'utf8').trim(), 'The board works offline.');
  assert.equal(getTask(store, task.id).status, 'review');
  assert.equal(currentClaim(store, task.id), undefined);
  assert.match(String(listComments(store, task.id).at(-1)?.body), /offline/i);
}

if (import.meta.main) {
  if (process.argv[2] !== '--confirm-subscription') throw new Error('Live tests consume ChatGPT quota. Run npm run test:live -- --confirm-subscription to opt in.');
  const trials = { prompts, background, skill };
  const selected = process.argv.slice(3);
  assert.ok(selected.every(name => Object.hasOwn(trials, name)), 'Choose prompts, background or skill');
  for (const [name, trial] of Object.entries(trials)) {
    if (selected.length && !selected.includes(name)) continue;
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'places-live-')));
    const cwd = join(root, 'workspace');
    const before = requests;
    console.log(`Starting ${name} with ${provider}/${model}`);
    try {
      mkdirSync(cwd);
      process.env.PLACES_HOME = join(root, 'home');
      const store = await openStore(process.env.PLACES_HOME, 'live');
      try {
        createProject(store, { key: 'DEMO', name: 'Demo' }, origin);
        await trial(store, cwd);
        console.log(`PASS ${name}`);
      } finally { store.db.close(); }
    } catch (e) {
      console.error(`FAIL ${name}:`, e instanceof Error ? e.message.slice(0, 250) : 'Unexpected error');
      process.exitCode = 1;
    } finally {
      console.log(`Model requests: ${requests - before} (${requests}/${total} total)`);
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
