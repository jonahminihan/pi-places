import { Editor, Input, type TUI } from '@earendil-works/pi-tui';
import { getSelectListTheme, type Theme } from '@earendil-works/pi-coding-agent';
import type { Ticket } from '../tickets.ts';
import type { Draft, Filter } from '../board.ts';
import { fieldTypes, type Field, type Fields } from '../fields.ts';
import { type WorkflowConfig } from '../config.ts';
import type { Project } from '../projects.ts';

type Options = { multiline?: boolean; choices?: string[] };
type FormField = [string, string?, Options?];
export type Form = {
  title: string;
  controls: (Options & { label: string; input: Input; initial: string; editor?: Editor })[];
  index: number;
  save: (values: string[]) => void;
  preview?: (values: string[]) => void;
};
export function form(title: string, fields: FormField[], save: Form['save']): Form {
  return { title, index: 0, save, controls: fields.map(([label, initial = '', options]) => {
    const input = new Input({ prompt: '' });
    input.setValue(initial);
    return { label, input, initial, ...options };
  }) };
}

export function prepareForm(dialog: Form, tui: TUI, theme: Theme) {
  for (const control of dialog.controls) {
    if (!control.multiline) continue;
    const editor = new Editor(tui, { borderColor: s => theme.fg('dim', s), selectList: getSelectListTheme() });
    editor.setText(control.initial);
    control.editor = editor;
  }
  return dialog;
}

export function controlValue(c: Form['controls'][number]) {
  return c.editor?.getExpandedText() ?? c.input.getValue();
}

function customInput(name: string, field: Field, value: unknown): FormField {
  const label = `${field.label ?? name}${field.required ? '*' : ''} (${field.type})`;
  const choices = field.type === 'boolean' ? ['false', 'true'] : field.type === 'select' ? field.options : undefined;
  return [label, typeof value === 'string' && field.type !== 'json' ? value : JSON.stringify(value), {
    multiline: field.type === 'text', choices: choices && !field.required ? ['', ...choices] : choices,
  }];
}

const csv = (value: string) => value.split(',').map(v => v.trim()).filter(Boolean);
function bool(value: string) {
  if (!['true', 'false'].includes(value.trim())) throw new Error('Enter true or false');
  return value.trim() === 'true';
}
function decode(field: Field, value: string) {
  if (!value) return undefined;
  if (field.type === 'boolean') return bool(value);
  if (field.type === 'number') return Number(value);
  if (field.type === 'json' || field.type === 'multiselect') return JSON.parse(value);
  return value;
}

export function projectForm(previous: Project | undefined, fields: Fields, cwd: string, save: (values: {
  key: string; name: string; directory: string; description: string; properties: Record<string, unknown>;
}) => void) {
  const entries = Object.entries(fields);
  const inputs: FormField[] = [['Name', previous?.name], ['Directory (optional)', previous ? previous.directory ?? '' : cwd],
    ['Description', previous?.description, { multiline: true }]];
  if (!previous) inputs.unshift(['Key (e.g. PL)']);
  for (const [name, field] of entries) {
    const value = previous?.properties[name] ?? field.default;
    inputs.push(customInput(name, field, value));
  }
  return form(previous ? `Edit ${previous.key}` : 'New project', inputs, values => {
    const key = previous?.key ?? values.shift()!;
    const [name, directory, description, ...extra] = values;
    const properties = { ...previous?.properties };
    entries.forEach(([name, field], i) => {
      const item = decode(field, extra[i]);
      if (item === undefined) delete properties[name];
      else properties[name] = item;
    });
    save({ key, name, directory, description, properties });
  });
}

export function ticketForm(config: WorkflowConfig, status: string, ticket: Ticket | undefined, requires: string[], save: (draft: Draft) => void) {
  const entries = Object.entries(config.fields?.tasks ?? {});
  const extra = { ...ticket?.properties };
  const fields: FormField[] = [
    ['Name', ticket?.name], ['Description · Markdown', ticket?.description, { multiline: true }],
    ['Status', status, { choices: config.statuses.map(s => s.id) }],
    ['Ready', String(ticket?.ready ?? false), { choices: ['false', 'true'] }],
    ['Block reason (blank clears)', ticket?.blocked_reason ?? ''], ['Requires (keys)', requires.join(', ')],
  ];
  for (const [key, field] of entries) {
    fields.push(customInput(key, field, Object.hasOwn(extra, key) ? extra[key] : field.default));
    delete extra[key];
  }
  fields.push(['Extra JSON', JSON.stringify(extra)]);
  return form(ticket ? `Edit ${ticket.key}` : `New ticket · ${status}`, fields, values => {
    const properties = JSON.parse(values.pop() || '{}');
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) throw new Error('Extra JSON must be an object');
    const [name, description, next, ready, reason, links, ...custom] = values;
    entries.forEach(([key, field], i) => {
      if (Object.hasOwn(properties, key)) throw new Error(`${key} already has its own field`);
      const value = decode(field, custom[i]);
      if (value !== undefined) properties[key] = value;
    });
    save({ name, description, status: next, ready: bool(ready), blockedReason: reason.trim() || null,
      requires: csv(links), properties });
  });
}

export function filterForm(filter: Filter, save: (value: Filter) => void) {
  const choices: Filter['mode'][] = ['all', 'ready', 'blocked', 'claimed'];
  return form('Filter tickets', [['Search', filter.query], ['Show', filter.mode, { choices }]], ([query, selection]) => {
    const mode = choices.find(v => v === selection);
    if (!mode) throw new Error('Choose all, ready, blocked or claimed');
    save({ query: query.trim(), mode });
  });
}

export function workflowForm(config: WorkflowConfig, save: (next: WorkflowConfig) => void) {
  const { workflow: roles } = config;
  return form('Workflow · use status IDs', [
    ['Initial', config.initialStatus], ['Available (comma list)', roles?.available.join(',')],
    ['Working', roles?.working], ['Review', roles?.review], ['Completed (comma list)', roles?.completed.join(',')],
  ], ([initialStatus, available, working, review, completed]) => save({ ...config, initialStatus,
    workflow: { available: csv(available), working: working || undefined, review: review || undefined, completed: csv(completed) } }));
}

export function fieldForm(fields: Fields, save: (fields: Fields) => void, name?: string) {
  const field = name ? fields[name] : undefined;
  return form(name ? `Edit field: ${name}` : 'New field', [
    ['Key', name], ['Label', field?.label], ['Type', field?.type ?? 'string'],
    ['Options (comma list)', field?.options?.join(',')], ['Default (JSON)', JSON.stringify(field?.default)],
    ['Required', String(field?.required ?? false)], ['Show on card', String(field?.showOnCard ?? false)],
    ['Minimum', field?.min?.toString()], ['Maximum', field?.max?.toString()],
  ], ([key, label, type, options, initial, required, card, min, max]) => {
    if (name && key !== name) throw new Error('Field keys are stable; edit the label instead');
    if (!name && Object.hasOwn(fields, key)) throw new Error('Field already exists');
    const kind = fieldTypes.find(t => t === type);
    if (!kind) throw new Error(`Types: ${fieldTypes.join(', ')}`);
    save({ ...fields, [key]: { ...field, label: label || key, type: kind, options: options ? csv(options) : undefined,
      default: initial ? JSON.parse(initial) : undefined, required: bool(required), showOnCard: bool(card),
      min: min ? Number(min) : undefined, max: max ? Number(max) : undefined } });
  });
}

export function preferenceForm(config: WorkflowConfig, enabled: boolean | undefined,
  save: (next: WorkflowConfig, enabled?: boolean) => void) {
  const inputs: [string, string][] = [['Show ticket IDs', String(config.board?.showIds ?? true)],
    ['Show readiness', String(config.board?.showReady ?? true)]];
  if (enabled !== undefined) inputs.push(['Automation enabled', String(enabled)]);
  return form('Preferences · true or false', inputs, ([ids, ready, automation]) => save({ ...config,
    board: { ...config.board, showIds: bool(ids), showReady: bool(ready) } }, automation === undefined ? undefined : bool(automation)));
}
