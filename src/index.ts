import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createProject, createTask, listProjects, listTasks, type Origin } from './core.ts';
import { openStore, type Store } from './database.ts';

function command(store: Store, args: string, origin: Origin) {
  if (!args || args === 'projects') {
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
  pi.on('session_start', (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.setStatus('places', '◆ Places');
  });
  pi.registerCommand('places', {
    description: 'List projects or create Places projects and tickets',
    async handler(args, ctx) {
      try {
        const store = await openStore();
        try {
          const result = command(store, args.trim(), {
            actor: 'user', source: 'command', sessionId: ctx.sessionManager.getSessionId(),
          });
          ctx.ui.notify(result, 'info');
        } finally {
          store.db.close();
        }
      } catch (error) {
        ctx.ui.notify(`Places: ${error instanceof Error ? error.message : error}`, 'error');
      }
    },
  });
}
