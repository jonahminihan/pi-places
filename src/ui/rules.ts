import { validate, type WorkflowConfig } from '../config.ts';
import type { Store } from '../database.ts';
import { dryRun, parseRule } from '../rules.ts';
import { form, type Form } from './forms.ts';

type Hook = NonNullable<WorkflowConfig['hooks']>[number];
export type Inspect = (title: string, lines: string[]) => void;

export function definitionText(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[^\x20-\x7e\n]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function ruleEditor(store: Store, projectId: number, config: WorkflowConfig, previous: Hook | undefined,
  save: (config: WorkflowConfig) => void, inspect: Inspect) {
  const hooks = config.hooks ?? [];
  let id = 'new-rule';
  for (let i = 2; hooks.some(h => h.id === id); i++) id = `new-rule-${i}`;
  const initial = previous ?? { id, enabled: false, event: 'places:task.status_changed',
    when: { to: config.workflow?.review ?? config.initialStatus }, action: { type: 'notify' } };
  function draft(text: string) {
    let candidate: Hook;
    try { candidate = JSON.parse(text); }
    catch { throw new Error('Invalid rule JSON. Check quotes, commas and braces.'); }
    if (typeof candidate?.enabled !== 'boolean') throw new Error('Set enabled to true or false');
    const rule = parseRule({ ...candidate, enabled: true }, store.home);
    if (!rule) throw new Error('Invalid rule: check ID, task event, filters, action fields and template path');
    if (hooks.some(h => h !== previous && h.id === rule.id)) throw new Error('Rule ID already exists');
    const next = { ...config, hooks: previous ? hooks.map(h => h === previous ? candidate : h) : [...hooks, candidate] };
    validate(next, 'Rule');
    return { rule, next, enabled: candidate.enabled };
  }
  const dialog: Form = form(previous ? 'Edit automation rule' : 'New automation rule',
    [['Rule JSON', definitionText(initial), { multiline: true }]], ([text]) => save(draft(text).next));
  dialog.preview = ([text]) => {
    const { rule, enabled } = draft(text);
    const { hits, examined, globalEnabled, approved } = dryRun(store, projectId, rule);
    const approval = rule.action.type === 'notify' ? 'not required' : approved ? 'approved' : 'required';
    inspect(`Dry run · ${rule.id} · ${rule.action.type}`, [
      `${hits.length} ${hits.length === 1 ? 'match' : 'matches'} / ${examined} recent ${rule.event} events`,
      `Global: ${globalEnabled ? 'on' : 'off'} · Rule: ${enabled ? 'on' : 'off'} · Approval: ${approval}`,
      'Filters only · no dispatch, claims or writes. Delivery checks still apply.',
      ...hits.map(h => `#${h.id} · ${h.ticket} · ${h.source}${h.status ? ` · ${h.status.from} → ${h.status.to}` : ''}`),
      '', 'Resolved definition', ...definitionText({ ...rule, enabled }).split('\n'),
    ]);
  };
  return dialog;
}
