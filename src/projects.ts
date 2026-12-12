import { isAbsolute, relative, sep, win32 } from 'node:path';
import { directory, projectConfig } from './config.ts';
import { type Origin, recordEvent } from './core.ts';
import { type Store, transaction } from './database.ts';
import { fieldValues } from './fields.ts';

export type Project = {
  id: number; key: string; name: string; description: string; directory: string | null;
  version: number; initial_config: string; properties: Record<string, unknown>;
};

export function projects({ db }: Store): Project[] {
  return db.prepare(`SELECT id, key, name, description, directory, version, initial_config, properties
    FROM projects WHERE archived_at IS NULL ORDER BY name`).all()
    .map(row => ({ ...row, properties: JSON.parse(String(row.properties)) }) as Project);
}

export function resolveProject(all: Project[], cwd: string, selected?: number) {
  const explicit = all.find(p => p.id === selected);
  if (explicit) return explicit;
  const paths = win32.isAbsolute(cwd) && !cwd.startsWith('/') ? win32 : { relative, sep, isAbsolute };
  let best: Project | undefined;
  let distance = Infinity;
  for (const project of all) {
    if (!project.directory) continue;
    const suffix = paths.relative(project.directory, cwd);
    if (paths.isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${paths.sep}`)) continue;
    if (suffix.length < distance) { best = project; distance = suffix.length; }
    else if (suffix.length === distance) best = undefined; // ambiguous: let the user choose
  }
  return best;
}

export function updateProject(store: Store, previous: Project, changes: Partial<Pick<Project,
  'name' | 'description' | 'directory' | 'properties'>> & { archive?: boolean }, origin: Origin) {
  const { db } = store;
  const name = (changes.name ?? previous.name).trim();
  if (!name) throw new Error('A project name is required');
  const properties = changes.properties ? fieldValues(projectConfig(store.home, previous.id, previous.initial_config)
    .fields?.projects, changes.properties) : previous.properties;
  const dir = directory(changes.directory === undefined ? previous.directory : changes.directory);
  transaction(db, () => {
    const now = Date.now();
    const after = db.prepare(`UPDATE projects SET name=?, description=?, directory=?, properties=?, archived_at=?,
      version=version+1, updated_at=? WHERE id=? AND version=? AND archived_at IS NULL
      RETURNING id, key, name, description, directory, properties, archived_at, version`)
      .get(name, changes.description ?? previous.description, dir, JSON.stringify(properties), changes.archive ? now : null,
        now, previous.id, previous.version);
    if (!after) throw new Error('Project changed. Cancel and refresh before retrying.');
    if (changes.archive) {
      const claims = db.prepare(`DELETE FROM claims WHERE taskid IN (SELECT id FROM tasks WHERE projectid=?)
        RETURNING taskid, owner, session_id, expires_at`).all(previous.id);
      for (const claim of claims) {
        recordEvent(store, origin, previous.id, Number(claim.taskid), 'places:claim.released', claim, null);
      }
    }
    const { initial_config: _, ...before } = previous;
    recordEvent(store, origin, previous.id, null, changes.archive ? 'places:project.archived' : 'places:project.updated', before, after);
  });
}
