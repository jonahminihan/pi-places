import { type Fields, validateFields } from './fields.ts';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, normalize, isAbsolute } from 'node:path';

export function directory(value?: string | null) {
  const path = value?.trim();
  if (!path) return null;
  if (path === '~' || /^~[\\/]/.test(path)) return join(homedir(), path.slice(2));
  if (!isAbsolute(path)) throw new Error('Use an absolute directory or leave it blank');
  return normalize(path);
}

export type WorkflowConfig = {
  statuses: { id: string; label: string; color?: string }[];
  initialStatus: string;
  workflow?: { available: string[]; working?: string; review?: string; completed: string[] };
  fields?: { projects?: Fields; tasks?: Fields };
  board?: { showIds?: boolean; showReady?: boolean };
  hooks?: { id?: string; enabled?: boolean; event?: string; action?: { type?: string; [key: string]: unknown };
    when?: { to?: string | string[]; from?: string | string[]; [key: string]: unknown } }[];
};

const defaults: WorkflowConfig = {
  statuses: [
    { id: 'backlog', label: 'Backlog' }, { id: 'todo', label: 'Todo' },
    { id: 'inprogress', label: 'In Progress' }, { id: 'review', label: 'Review' },
    { id: 'done', label: 'Done' },
  ],
  initialStatus: 'backlog',
  workflow: { available: ['todo'], working: 'inprogress', review: 'review', completed: ['done'] },
};

export function placesHome() {
  const override = process.env.PLACES_HOME;
  if (override !== undefined && !override.trim()) throw new Error('PLACES_HOME is empty');
  return resolve(override ?? join(homedir(), '.places'));
}

// Publish complete JSON without replacing a file another Pi process just created.
function ensureConfig(dir: string, initial: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'config.json');
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = join(dir, `${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, initial, { flag: 'wx', mode: 0o600 });
    linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(temp, { force: true });
  }
  return readFileSync(file, 'utf8');
}

export function initializeHome(home: string) {
  for (const dir of ['', 'projects', 'hooks', 'prompts', 'logs', 'backups']) {
    mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
  }
  ensureConfig(home, JSON.stringify({ version: 1, defaults, automation: { enabled: false } }, null, 2) + '\n');
}

export function parseConfig(text: string, path: string) {
  try {
    return JSON.parse(text);
  } catch (error) {
    // V8 may quote configuration content in its SyntaxError. Keep the location,
    // never the source snippet (it can contain command arguments or credentials).
    const location = String(error).match(/line \d+ column \d+|position \d+/g)?.join(', ');
    throw new Error(`${path}: SyntaxError: invalid JSON${location ? ` at ${location}` : ''}`);
  }
}

export function validate(config: WorkflowConfig, file: string) {
  if (!Array.isArray(config?.statuses) || typeof config.initialStatus !== 'string' ||
      !config.statuses.every(s => typeof s?.id === 'string' && s.id.trim()) ||
      new Set(config.statuses.map(s => s.id)).size !== config.statuses.length ||
      !config.statuses.some(s => s.id === config.initialStatus)) {
    throw new Error(`${file}: expected unique status IDs including initialStatus`);
  }
  // Both the dependency view and the SQLite eligibility query rely on these arrays.
  // In particular a null entry in SQL NOT IN would hide unresolved blockers.
  const roles = config.workflow;
  if (roles !== undefined) {
    const ids = new Set(config.statuses.map(s => s.id));
    for (const role of ['available', 'completed'] as const) {
      const values = roles?.[role];
      if (!Array.isArray(values) || values.some(id => !ids.has(id)) || new Set(values).size !== values.length) {
        throw new Error(`${file}: workflow.${role} must list unique configured status IDs`);
      }
    }
    if (roles.available.some(id => roles.completed.includes(id))) {
      throw new Error(`${file}: completed statuses cannot also be available for claims`);
    }
  }
  const validId = (id: string) => config.statuses.some(s => s.id === id);
  for (const status of config.statuses) {
    if ((status.label !== undefined && typeof status.label !== 'string') ||
        (status.color !== undefined && typeof status.color !== 'string')) throw new Error(`${file}: invalid status label or color`);
  }
  for (const id of [roles?.working, roles?.review]) {
    if (id && !validId(id)) throw new Error(`${file}: unknown workflow status ${id}`);
  }
  if (config.hooks !== undefined && !Array.isArray(config.hooks)) throw new Error(`${file}: hooks must be an array`);
  for (const hook of config.hooks ?? []) {
    if (!hook || typeof hook !== 'object' || Array.isArray(hook)) throw new Error(`${file}: each hook must be an object`);
    for (const ref of [hook.when?.from, hook.when?.to]) {
      if (ref && !(Array.isArray(ref) ? ref : [ref]).every(validId)) throw new Error(`${file}: unknown status in hook`);
    }
  }
  validateFields(config.fields?.projects ?? {});
  validateFields(config.fields?.tasks ?? {});
  return config;
}

export function projectDefaults(home: string) {
  const file = join(home, 'config.json');
  const config = parseConfig(readFileSync(file, 'utf8'), file);
  return JSON.stringify(validate(config?.defaults, file), null, 2) + '\n';
}

export function projectConfig(home: string, id: number, initial: string) {
  const dir = join(home, 'projects', String(id));
  const file = join(dir, 'config.json');
  return validate(parseConfig(ensureConfig(dir, initial), file), file);
}
