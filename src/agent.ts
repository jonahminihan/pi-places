import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Ticket } from './tickets.ts';

export type AgentAction = {
  type: 'agent'; provider: string; model: string; instruction: string;
  role: 'available' | 'working' | 'review'; timeoutMs: number; maxTurns: number;
  tools: ('read' | 'edit')[]; workspace?: string; files?: string[]; reviewStatus?: string;
}

export function validAgent(a: Record<string, unknown>) {
  const keys = ['type','provider','model','instruction','role','timeoutMs','maxTurns','tools','workspace','files','reviewStatus'];
  const id = (v: unknown) => typeof v === 'string' && /^[\w.:/-]{1,150}$/.test(v);
  const bounded = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  if (!Object.keys(a).every(k => keys.includes(k)) || !id(a.provider) || !id(a.model) ||
      typeof a.instruction !== 'string' || !a.instruction.trim() || a.instruction.length > 8192 ||
      typeof a.role !== 'string' || !['available','working','review'].includes(a.role) ||
      !bounded(a.timeoutMs, 1000, 3600000) || !bounded(a.maxTurns, 1, 50) || !Array.isArray(a.tools)) return false;
  if ('reviewStatus' in a && (a.role !== 'working' || !a.tools.includes('edit') ||
      typeof a.reviewStatus !== 'string' || !a.reviewStatus.trim())) return false;
  if (!a.tools.length) return a.workspace === undefined && a.files === undefined;
  if (a.tools[0] !== 'read' || a.tools.length > 2 || (a.tools.length === 2 && a.tools[1] !== 'edit')) return false;
  return typeof a.workspace === 'string' && isAbsolute(a.workspace) && !/[\x00-\x1f\x7f-\x9f]/.test(a.workspace) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(a.workspace)) &&
    Array.isArray(a.files) && a.files.length >= 1 && a.files.length <= 20 &&
    a.files.every(f => typeof f === 'string' && f.length <= 240 && f.split('/').every(part =>
      /^[a-zA-Z0-9_-][\w.-]*$/.test(part) && !part.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)));
}

// No built-in filesystem tools. Serve approved, existing small text files only.
// Stage at most one replacement; commit after the final job/claim check.
export function agentFiles(action: AgentAction) {
  const snapshots = new Map<string, string>();
  let staged: { file: string; text: string } | undefined;
  function load(file: string) {
    const root = action.workspace!;
    const path = join(root, file);
    if (realpathSync.native(root) !== normalize(root) || realpathSync.native(path) !== path) throw new Error('Noncanonical workspace path');
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw new Error('Unsupported file');
    const data = readFileSync(path);
    if (data.includes(0) || !Buffer.from(data.toString()).equals(data)) throw new Error('Expected UTF-8 text');
    return data.toString();
  }
  for (const file of action.files ?? []) snapshots.set(file, load(file));
  return {
    read(file: string) {
      if (!snapshots.has(file)) throw new Error('Unapproved file');
      return staged?.file === file ? staged.text : snapshots.get(file)!;
    },
    edit(file: string, text: string) {
      if (!action.tools.includes('edit') || !snapshots.has(file) || (staged && staged.file !== file) ||
          !text.trim() || text.includes('\0') || Buffer.byteLength(text) > 65536) throw new Error('Edit not allowed');
      staged = { file, text };
    },
    hasChange() { return !!staged && staged.text !== snapshots.get(staged.file); },
    commit() {
      if (!staged) return;
      const { file, text } = staged;
      if (load(file) !== snapshots.get(file)) throw new Error('Workspace changed');
      const path = join(action.workspace!, file);
      const tmp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(tmp, text, { flag: 'wx', mode: lstatSync(path).mode & 0o777 });
      try { renameSync(tmp, path); } finally { rmSync(tmp, { force: true }); }
      return file;
    },
  };
}

export interface AgentRequest {
  action: AgentAction; task: Ticket; signal: AbortSignal; files: Pick<ReturnType<typeof agentFiles>, 'read' | 'edit'>;
  progress: (turn: number, tools: number) => void;
}
export type AgentRunner = (request: AgentRequest) => Promise<string>;
