import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfig, projectConfig, validate, type WorkflowConfig } from './config.ts';
import { recordEvent, type Origin } from './core.ts';
import { stopJobs } from './jobs.ts';
import { parseRule, signature } from './rules.ts';
import { migrateStatus } from './tickets.ts';
import { type Store, transaction } from './database.ts';
import type { Project } from './projects.ts';

export function settings(store: Store, project?: Project) {
  if (project) projectConfig(store.home, project.id, project.initial_config);
  const file = project ? join(store.home, 'projects', String(project.id), 'config.json') : join(store.home, 'config.json');
  const original = readFileSync(file, 'utf8');
  const root = parseConfig(original, file);
  const config = validate(project ? root : root?.defaults, file);
  return { file, original, root, config, project };
}
export type Settings = ReturnType<typeof settings>;

function checkUnchanged(store: Store, edit: Settings) {
  if (readFileSync(edit.file, 'utf8') !== edit.original) throw new Error('Settings changed. Cancel and refresh before retrying.');
  if (edit.project && !store.db.prepare('SELECT 1 FROM projects WHERE id=? AND archived_at IS NULL').get(edit.project.id)) {
    throw new Error('Project archived');
  }
}

export function statusCount(store: Store, project: Project | undefined, status: string) {
  return project ? Number(store.db.prepare('SELECT count(*) AS n FROM tasks WHERE projectid=? AND status=?')
    .get(project.id, status)?.n) : 0;
}

export function saveSettings(store: Store, edit: Settings, config: WorkflowConfig, automation?: boolean,
  origin: Origin = { actor: 'user', source: 'settings' }) {
  validate(config, edit.file);
  const output = edit.project ? config : { ...edit.root, defaults: config,
    ...(automation === undefined ? {} : { automation: { ...edit.root.automation, enabled: automation } }) };
  const temp = `${edit.file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    transaction(store.db, () => {
      checkUnchanged(store, edit);
      for (const { id } of edit.config.statuses) {
        if (!config.statuses.some(s => s.id === id) && statusCount(store, edit.project, id)) {
          throw new Error(`Move tickets out of ${id} before removing it`);
        }
      }
      if (!edit.project && automation === false) stopJobs(store, origin);
      if (edit.project) {
        if (JSON.stringify(edit.config.hooks) !== JSON.stringify(config.hooks)) {
          const enabled = new Map<string, string>();
          for (const hook of config.hooks ?? []) {
            const rule = parseRule(hook, store.home);
            if (!rule) continue;
            if (enabled.has(rule.id)) throw new Error(`Duplicate active rule: ${rule.id}`);
            enabled.set(rule.id, signature(rule));
          }
          stopJobs(store, origin, edit.project.id, (id, hash) => enabled.get(id) !== hash);
        }
        // Report changed section names, never raw actions, prompts or secret references.
        const old = edit.config as Record<string, unknown>, next = config as Record<string, unknown>;
        const sections = [...new Set([...Object.keys(old), ...Object.keys(next)])]
          .filter(k => JSON.stringify(old[k]) !== JSON.stringify(next[k]));
        if (sections.length) recordEvent(store, origin, edit.project.id, null, 'places:project.config_changed', null, { sections });
      }
      renameSync(temp, edit.file);
    });
  } finally { rmSync(temp, { force: true }); }
}

// Moving tickets is an explicit, separately confirmed operation. Both statuses
// remain valid if the process stops before the subsequent empty-column removal.
export function emptyStatus(store: Store, edit: Settings, from: string, to: string, count: number, origin: Origin) {
  const { project } = edit;
  if (!project || from === to || !edit.config.statuses.some(s => s.id === to)) throw new Error('Choose a different destination status ID');
  const { db } = store;
  transaction(db, () => {
    checkUnchanged(store, edit);
    migrateStatus(store, project.id, edit.config, from, to, count, origin);
  });
}
