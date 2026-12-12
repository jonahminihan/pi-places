import { randomUUID } from 'node:crypto';
import { runAgent } from './agent-sdk.ts';
import { startBridge } from './bridge.ts';
import { registerPlacesTools } from './tools.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { placesHome } from './config.ts';
import { projects, resolveProject } from './projects.ts';
import { pages, showPlaces } from './ui/app.ts';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createProject, createTask, listProjects, listTasks, type Origin } from './core.ts';
import { openStore, type Store } from './database.ts';

function command(store: Store, args: string, origin: Origin) {
  if (args === 'list') {
    const projects = listProjects(store);
    return projects.length ? projects.map(p => `${p.key} · ${p.name}`).join('\n')
      : 'No projects yet. Try /places project new PL Places';
  }
  const create = /^(project|task) new (\S+)\s+(.+)$/.exec(args);
  if (create) {
    const [, kind, key, name] = create;
    const item = kind === 'project' ? createProject(store, { key, name }, origin)
      : createTask(store, key, { name }, origin);
    return `Created ${item.key}: ${item.name}`;
  }
  const list = /^tasks (\S+)$/.exec(args);
  if (list) {
    const tasks = listTasks(store, list[1]);
    return tasks.map(t => `${t.key} [${t.status}] ${t.name}`).join('\n') || 'No tickets yet.';
  }
  throw new Error('Use /places projects, project new KEY Name, task new KEY Name, or tasks KEY');
}

export default function places(pi: ExtensionAPI) {
  const selection = 'places:selection';
  const runtimeId = randomUUID();
  let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
  function selected(ctx: ExtensionContext) {
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === 'custom' && e.customType === selection);
    return entry?.type === 'custom' && typeof entry.data === 'number' ? entry.data : undefined;
  }
  function footer(ctx: ExtensionContext, name?: string) {
    if (ctx.hasUI) ctx.ui.setStatus('places', `◆ ${name?.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') ?? 'No project'}`);
  }
  async function refresh(_event: unknown, ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (!existsSync(join(placesHome(), 'places.db'))) return footer(ctx);
    const store = await openStore();
    try { footer(ctx, resolveProject(projects(store), ctx.cwd, selected(ctx))?.name); }
    finally { store.db.close(); }
  }
  function select(ctx: ExtensionContext, id?: number) {
    if (selected(ctx) === id) return;
    pi.appendEntry(selection, id ?? null);
    pi.events.emit('places:project.selected', { version: 1, runtimeId, sessionId: ctx.sessionManager.getSessionId(),
      projectId: id ?? null, delivery: 'local' });
  }
  registerPlacesTools(pi, { selected, select, footer, runtimeId, poll: () => bridge?.poll() });
  pi.on('session_start', async (event, ctx) => {
    await bridge?.close();
    bridge = await startBridge(runtimeId, {
      emit: payload => pi.events.emit(payload.type, payload),
      notify: ctx.mode === 'tui' ? message => ctx.ui.notify(message, 'info') : undefined,
      agent: ctx.mode === 'tui' ? runAgent : undefined,
      prompt: ctx.mode === 'tui' ? {
        sessionId: () => ctx.sessionManager.getSessionId(),
        hasModel: () => !!ctx.model,
        isIdle: () => ctx.isIdle(),
        send: (text, options) => pi.sendUserMessage(text, options),
      } : undefined,
      report: error => console.error('Places event bridge:', error),
    });
    await refresh(event, ctx);
  });
  pi.on('session_shutdown', async () => { await bridge?.close(); bridge = undefined; });
  pi.on('session_tree', refresh);
  pi.registerCommand('places', {
    description: 'Open Places: board, projects, activity or settings',
    async handler(args, ctx) {
      try {
        const store = await openStore(undefined, runtimeId);
        try {
          const page = pages.find(p => p.toLowerCase() === args.trim().toLowerCase());
          if (!args.trim() || page) {
            if (ctx.mode !== 'tui') throw new Error('Use /places list outside the interactive terminal');
            const explicit = selected(ctx);
            const active = resolveProject(projects(store), ctx.cwd, explicit);
            await showPlaces(ctx, store, page ?? (active ? 'Board' : 'Projects'), explicit, (project, override) => {
              select(ctx, override);
              footer(ctx, project?.name);
            });
            return;
          }
          const result = command(store, args.trim(), {
            actor: 'user', source: 'command', sessionId: ctx.sessionManager.getSessionId(),
          });
          ctx.ui.notify(result, 'info');
        } finally {
          store.db.close();
          await bridge?.poll();
        }
      } catch (error) {
        ctx.ui.notify(`Places: ${error instanceof Error ? error.message : error}`, 'error');
      }
    },
  });
}
