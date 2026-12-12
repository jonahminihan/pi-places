import { Input } from '@earendil-works/pi-tui';
import { fieldTypes, type Field, type Fields } from '../fields.ts';
import { type WorkflowConfig } from '../config.ts';
import type { Project } from '../projects.ts';

export type Form = {
  title: string;
  controls: { label: string; input: Input; initial: string }[];
  index: number;
  save: (values: string[]) => void;
};
export function form(title: string, fields: [string, string?][], save: Form['save']): Form {
  return { title, index: 0, save, controls: fields.map(([label, initial = '']) => {
    const input = new Input({ prompt: '' });
    input.setValue(initial);
    return { label, input, initial };
  }) };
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

export function projectForm(previous: Project | undefined, fields: Fields, save: (values: {
  key: string; name: string; directory: string; description: string; properties: Record<string, unknown>;
}) => void) {
  const entries = Object.entries(fields);
  const inputs: [string, string?][] = [['Name', previous?.name], ['Directory (optional)', previous?.directory ?? ''],
    ['Description', previous?.description]];
  if (!previous) inputs.unshift(['Key (e.g. PL)']);
  for (const [name, field] of entries) {
    const value = previous?.properties[name] ?? field.default;
    const label = `${field.label ?? name}${field.required ? '*' : ''} (${field.options?.join('/') ?? field.type})`;
    inputs.push([label, typeof value === 'string' && field.type !== 'json' ? value : JSON.stringify(value)]);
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
  if (enabled !== undefined) inputs.push(['Automation (future)', String(enabled)]);
  return form('Preferences · true or false', inputs, ([ids, ready, automation]) => save({ ...config,
    board: { ...config.board, showIds: bool(ids), showReady: bool(ready) } }, automation === undefined ? undefined : bool(automation)));
}
