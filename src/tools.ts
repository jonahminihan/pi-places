import { StringEnum as piEnum } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, type Static, type TSchema } from 'typebox';
import { saveTicket } from './board.ts';
import { assertClaim, changeClaim, claimNext, currentClaim } from './claims.ts';
import { createProject, type Origin } from './core.ts';
import { openStore, transaction, type Store } from './database.ts';
import { changeDependency, dependencies } from './dependencies.ts';
import { projects, resolveProject, updateProject, type Project } from './projects.ts';
import { bounds, pageOf, resolveKey, searchTickets, timeline } from './queries.ts';
import { settings } from './settings.ts';
import { addComment, getTask, updateTask } from './tickets.ts';

// Pi 1.10 returns pi-schema types; preserve the literal union in TypeBox as well.
function StringEnum<T extends readonly string[]>(values: T) {
  return Type.Unsafe<T[number]>(piEnum(values));
}
const opt = Type.Optional;
const text = Type.String();
const project = Type.String({ description: 'Stable project key, e.g. PL (defaults to current selection where optional)' });
const key = Type.String({ description: 'Full ticket key, e.g. PL-42', pattern: '^[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*$' });
const version = Type.Integer({ minimum: 1, description: 'Current version from get; re-read on conflict' });
const properties = Type.Unsafe<Record<string, unknown>>({ type: 'object', additionalProperties: true, description: 'JSON properties. Updates merge top-level keys.' });
const paging = { offset: opt(Type.Integer({ minimum: 0 })), limit: opt(Type.Integer({ minimum: 1, maximum: 50 })) };
const guard = { requireClaim: opt(Type.Boolean({ description: 'Workers: set true to require your live claim before writing' })) };
const strict = { additionalProperties: false };
const outputSchema = Type.Object({ data: Type.Unknown() });

interface Session {
  runtimeId?: string;
  poll?(): Promise<void> | undefined;
  selected(ctx: ExtensionContext): number | undefined;
  select(ctx: ExtensionContext, id: number | undefined): void;
  footer(ctx: ExtensionContext, name?: string): void;
}
interface Call {
  store: Store; origin: Origin; ctx: ExtensionContext;
  resolve(key?: string): Project;
  mutate<T>(key: string, requireClaim: boolean | undefined, fn: (id: number) => T): T;
}

export function registerPlacesTools(pi: ExtensionAPI, session: Session) {
  // The opaque ownership token stays in this extension instance, never in tool
  // results, model prompts, ticket comments or persisted Pi transcripts.
  const leases = new Map<string, string>();
  const leaseKey = (origin: Origin, id: number) => `${origin.sessionId}:${id}`;
  pi.on('session_shutdown', () => { leases.clear(); });

  function register<T extends TSchema>(name: string, description: string, parameters: T,
    run: (call: Call, input: Static<T>) => unknown, readOnly = false) {
    pi.registerTool({
      name: `places_${name}`, label: `Places · ${name.replaceAll('_', ' ')}`, description, parameters, outputSchema,
      executionMode: 'sequential', annotations: { readOnlyHint: readOnly, openWorldHint: false },
      async execute(_callId, input, signal, _update, ctx) {
        signal?.throwIfAborted();
        const store = await openStore(undefined, session.runtimeId);
        try {
          signal?.throwIfAborted();
          const sessionId = ctx.sessionManager.getSessionId();
          const origin = { actor: `Pi ${sessionId.slice(0, 8)}`, sessionId, source: 'tool' };
          const data = run({ store, ctx, origin,
            resolve(key) {
              const all = projects(store);
              const p = key === undefined ? resolveProject(all, ctx.cwd, session.selected(ctx)) : all.find(p => p.key === key.toUpperCase());
              if (!p) throw new Error(key === undefined ? 'No selected project. Specify a project key.' : `Unknown project ${key}`);
              return p;
            },
            mutate(ticketKey, requireClaim, fn) {
              return transaction(store.db, () => {
                const { id } = resolveKey(store, ticketKey);
                if (requireClaim) assertClaim(store, id, leases.get(leaseKey(origin, id)) ?? '', origin);
                return fn(id);
              });
            },
          }, input);
          const text = JSON.stringify({ data });
          const result = JSON.parse(text);
          return { content: [{ type: 'text', text }], details: result, structuredContent: result };
        } finally { store.db.close(); await session.poll?.(); }
      },
    });
  }

  register('project', 'List, get workflow/fields, select, create or update projects. Select auto clears the session override. Update requires project and version.',
    Type.Object({ action: StringEnum(['list', 'get', 'select', 'auto', 'create', 'update'] as const), project: opt(project),
      name: opt(text), description: opt(text), directory: opt(text), properties: opt(properties), version: opt(version), ...paging }, strict),
    ({ store, ctx, origin, resolve }, input) => {
      const active = () => resolveProject(projects(store), ctx.cwd, session.selected(ctx));
      if (input.action === 'list') {
        const { offset, limit } = bounds(input);
        const rows = projects(store).slice(offset, offset + limit + 1).map(({ key, name, directory, version }) => ({ key, name, directory, version }));
        return { current: active()?.key ?? null, ...pageOf(rows, input) };
      }
      if (input.action === 'auto') {
        session.select(ctx, undefined);
        const p = active();
        session.footer(ctx, p?.name);
        return { current: p?.key ?? null };
      }
      if (input.action !== 'get' && !input.project) throw new Error('Specify project key');
      if (input.action === 'create') {
        if (!input.name) throw new Error('Specify name');
        const p = createProject(store, { ...input, key: input.project!, name: input.name }, origin);
        session.footer(ctx, active()?.name);
        return p;
      }
      const p = resolve(input.project);
      if (input.action === 'select') {
        session.select(ctx, p.id);
        session.footer(ctx, p.name);
        return { current: p.key };
      }
      if (input.action === 'update') {
        if (input.version !== p.version) throw new Error('Missing or stale project version. Get project first.');
        updateProject(store, p, { name: input.name, directory: input.directory, description: input.description,
          properties: input.properties && { ...p.properties, ...input.properties } }, origin);
        session.footer(ctx, active()?.name);
        return { key: p.key, version: p.version + 1 };
      }
      const { statuses, initialStatus, workflow, fields } = settings(store, p).config;
      const { initial_config: _, ...info } = p;
      return { ...info, statuses, initialStatus, workflow, fields: fields ?? {} };
    });

  register('task_list', 'Search tickets newest first. Filter by status ID, readiness, effective blockers, claim or archived-only. Follow nextOffset.',
    Type.Object({ project: opt(project), query: opt(text), status: opt(text), ready: opt(Type.Boolean()),
      blocked: opt(Type.Boolean()), claimed: opt(Type.Boolean()), archived: opt(Type.Boolean()), ...paging }, strict),
    ({ store, resolve }, input) => searchTickets(store, resolve(input.project), input), true);

  register('task_get', 'Read a ticket, version, dependencies, effective blockers and current claim. Read comments with places_history.',
    Type.Object({ key }, strict), ({ store }, input) => {
      const { id } = resolveKey(store, input.key);
      return { ...getTask(store, id), ...dependencies(store, id), claim: currentClaim(store, id) ?? null };
    }, true);

  register('task_create', 'Create a ticket with optional prerequisite keys. Defaults to initial status and not ready. Does not emit a status change.',
    Type.Object({ project: opt(project), name: text, description: opt(text), ready: opt(Type.Boolean()), status: opt(text),
      properties: opt(properties), requires: opt(Type.Array(key)), blockedReason: opt(text) }, strict),
    ({ store, origin, resolve }, input) => {
      const p = resolve(input.project);
      return saveTicket(store, p, { name: input.name, description: input.description ?? '', ready: input.ready ?? false,
        status: input.status ?? settings(store, p).config.initialStatus, properties: input.properties ?? {},
        requires: input.requires ?? [], blockedReason: input.blockedReason?.trim() || null }, origin);
    });

  register('task_update', 'Patch a ticket. A nonempty blockedReason blocks, comments and releases the claim. Use unblock:true to clear only the explicit block.',
    Type.Object({ key, version, name: opt(text), description: opt(text), ready: opt(Type.Boolean()), properties: opt(properties),
      blockedReason: opt(text), unblock: opt(Type.Boolean()), ...guard }, strict),
    ({ store, origin, mutate }, input) => mutate(input.key, input.requireClaim, id => {
      if (input.unblock && input.blockedReason !== undefined) throw new Error('Choose block or unblock, not both');
      return updateTask(store, id, input.version, { name: input.name, description: input.description, ready: input.ready,
        properties: input.properties && { ...getTask(store, id).properties, ...input.properties },
        blockedReason: input.unblock ? null : input.blockedReason }, origin);
    }));

  register('task_move', 'Move to a status ID. Use before for an insertion anchor or append:true to reorder to the end. Completed columns sort by entry time.',
    Type.Object({ key, version, status: text, before: opt(key), append: opt(Type.Boolean()), ...guard }, strict),
    ({ store, origin, mutate }, input) => mutate(input.key, input.requireClaim, id => {
      if (input.before && input.append) throw new Error('Choose before or append, not both');
      return updateTask(store, id, input.version, { status: input.status,
        beforeId: input.before ? resolveKey(store, input.before).id : input.append ? null : undefined }, origin);
    }));

  register('task_archive', 'Archive a ticket or restore an archived ticket. Never deletes history.',
    Type.Object({ key, version, action: StringEnum(['archive', 'restore'] as const), ...guard }, strict),
    ({ store, origin, mutate }, input) => mutate(input.key, input.requireClaim, id =>
      updateTask(store, id, input.version, { archived: input.action === 'archive' }, origin)));

  register('comment', 'Append an attributed Markdown comment or progress update without changing the ticket version.',
    Type.Object({ key, body: text, ...guard }, strict), ({ store, origin, mutate }, input) =>
      mutate(input.key, input.requireClaim, id => addComment(store, id, input.body, origin)));

  register('history', 'Read comments or ticket event history, newest first. Follow nextOffset.',
    Type.Object({ key, kind: StringEnum(['comments', 'history'] as const), ...paging }, strict),
    ({ store }, input) => timeline(store, resolveKey(store, input.key).id, input.kind, input), true);

  register('dependency', 'Add or remove a same-project prerequisite: key depends on requires. Read both directions via places_task_get.',
    Type.Object({ key, requires: key, action: StringEnum(['add', 'remove'] as const), ...guard }, strict),
    ({ store, origin, mutate }, input) => mutate(input.key, input.requireClaim, id => {
      changeDependency(store, id, resolveKey(store, input.requires).id, input.action, origin);
      return dependencies(store, id);
    }));

  register('claim', 'Acquire next eligible or specific ready ticket; role available by default, review for reviews, working requires key. Heartbeat or release by key in the same runtime. Lease 15 minutes.',
    Type.Object({ action: StringEnum(['acquire', 'heartbeat', 'release'] as const), project: opt(project), key: opt(key),
      role: opt(StringEnum(['available', 'working', 'review'] as const)) }, strict),
    ({ store, origin, resolve }, input) => {
      const target = input.key ? resolveKey(store, input.key) : undefined;
      if (target && input.project && target.project !== input.project.toUpperCase()) throw new Error('Ticket and project disagree');
      if (input.action === 'acquire') {
        const p = resolve(target?.project ?? input.project);
        const claim = claimNext(store, p.key, origin, { taskId: target?.id, role: input.role });
        if (!claim) return { acquired: false };
        leases.set(leaseKey(origin, claim.task.id), claim.token);
        return { acquired: true, ticket: claim.task, expiresAt: claim.expiresAt };
      }
      if (!target) throw new Error('Specify a ticket key');
      const handle = leaseKey(origin, target.id);
      const expiresAt = changeClaim(store, target.id, leases.get(handle) ?? '', input.action, origin);
      if (expiresAt === null) leases.delete(handle);
      return { key: input.key, expiresAt };
    });
}
