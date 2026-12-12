import { createHash } from 'node:crypto';
import { copyFileSync, constants, createReadStream, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { placesHome, validate } from './config.ts';
import { openStore } from './database.ts';
import { resetRestoredJobs } from './jobs.ts';

const database = 'snapshot.sqlite';
const roots = ['config.json', 'projects', 'prompts', 'hooks'];

function check(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('Snapshot failed SQLite integrity checks');
  }
  db.prepare('SELECT id FROM projects LIMIT 1').get();
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

// Paths always come from the filesystem, never from manifest entries. Reject
// links and special files instead of following them outside the source tree.
function files(home: string) {
  const paths: string[] = [];
  function visit(name: string) {
    const path = join(home, name);
    const info = lstatSync(path);
    if (info.isDirectory()) {
      for (const child of readdirSync(path)) visit(`${name}/${child}`);
    } else if (info.isFile()) paths.push(name);
    else throw new Error(`Unsupported link or special file: ${name}`);
  }
  for (const name of roots) visit(name);
  return paths.sort();
}

function copy(source: string, dest: string, names: string[]) {
  for (const name of names) {
    const path = join(source, name);
    if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${name}`);
    const target = join(dest, name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(path, target, constants.COPYFILE_EXCL);
  }
}

async function checksums(dir: string, names: string[]) {
  const result = [];
  for (const name of names) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, name))) digest.update(chunk);
    result.push([name, digest.digest('hex')]);
  }
  return result;
}

export async function createBackup(home = placesHome()) {
  const path = join(home, 'places.db');
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular Places database');
  const folder = join(home, 'backups');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) throw new Error('Expected a local backups directory');
  const db = new DatabaseSync(path, { readOnly: true });
  let dest: string | undefined;
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const revision = () => db.prepare('PRAGMA data_version').get()?.data_version;
    const before = revision();
    dest = mkdtempSync(join(folder, `places-${Date.now()}-`));
    for (const dir of roots.slice(1)) mkdirSync(join(dest, dir), { mode: 0o700 });
    const names = files(home);
    copy(home, dest, names);
    await backup(db, join(dest, database));
    const snapshot = new DatabaseSync(join(dest, database));
    let schema;
    try {
      snapshot.exec('PRAGMA journal_mode=DELETE');
      schema = check(snapshot);
    } finally { snapshot.close(); }
    const content = await checksums(dest, names);
    const original = await checksums(home, files(home));
    if (revision() !== before || JSON.stringify(original) !== JSON.stringify(content)) {
      throw new Error('Places changed during backup. Pause writes and retry.');
    }
    const manifest = { format: 1, schema, files: [...content, ...await checksums(dest, [database])] };
    writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    return dest;
  } catch (err) {
    if (dest) rmSync(dest, { recursive: true, force: true });
    throw err;
  } finally { db.close(); }
}

export async function restoreBackup(source: string, target: string) {
  const dir = realpathSync(source);
  const resolved = resolve(target);
  const dest = join(realpathSync(dirname(resolved)), basename(resolved));
  const from = relative(dir, dest);
  if (!isAbsolute(from) && from !== '..' && !from.startsWith(`..${sep}`)) throw new Error('Restore outside the backup directory');
  const manifestPath = join(dir, 'manifest.json');
  if (!lstatSync(manifestPath).isFile()) throw new Error('Invalid backup manifest');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest?.format !== 1 || !Array.isArray(manifest.files)) throw new Error('Unsupported backup format');
  const names = [...files(dir), database];
  // Exclusive creation: never merge into, replace or clean up an existing home.
  mkdirSync(dest, { mode: 0o700 });
  try {
    copy(dir, dest, names);
    if (JSON.stringify(await checksums(dest, names)) !== JSON.stringify(manifest.files)) throw new Error('Backup checksum mismatch');
    const global = join(dest, 'config.json');
    const root = JSON.parse(readFileSync(global, 'utf8'));
    validate(root.defaults, global);
    root.automation = { ...root.automation, enabled: false };
    writeFileSync(global, JSON.stringify(root, null, 2) + '\n', { mode: 0o600, flush: true });
    const db = new DatabaseSync(join(dest, database), { readOnly: true });
    try {
      if (check(db) !== manifest.schema) throw new Error('Backup schema mismatch');
    } finally { db.close(); }
    renameSync(join(dest, database), join(dest, 'places.db'));
    const store = await openStore(dest);
    try {
      resetRestoredJobs(store);
      check(store.db);
    } finally { store.db.close(); }
    return dest;
  } catch (err) {
    rmSync(dest, { recursive: true, force: true, maxRetries: 5 });
    throw err;
  }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'create' && !args.length) console.log(await createBackup());
  else if (command === 'restore' && args.length === 2) console.log(await restoreBackup(args[0], args[1]));
  else throw new Error('Usage: node src/backup.ts create | restore <snapshot-directory> <new-home>');
}
