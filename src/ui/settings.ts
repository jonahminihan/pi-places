import { definitionText, ruleEditor, type Inspect } from './rules.ts';
import type { WorkflowConfig } from '../config.ts';
import { setTrust } from '../jobs.ts';
import { notificationRule, parseRule, signature, trusted } from '../rules.ts';
import type { Store } from '../database.ts';
import type { Origin } from '../core.ts';
import { emptyStatus, saveSettings, settings, statusCount, type Settings } from '../settings.ts';
import { fieldForm, form, preferenceForm, workflowForm, type Form } from './forms.ts';

export interface Row {
  text: string;
  open?: () => void;
  remove?: () => void;
  edit?: () => void;
  preview?: () => void;
  toggle?: () => void;
  newRule?: () => void;
  move?: (direction: number) => void;
}
export function settingsRows(store: Store, edit: Settings, origin: Origin, ui: {
  form: (dialog: Form) => void; inspect: Inspect; confirm: (question: string, action: () => void) => void;
  saved: (message: string, delta?: number) => void;
}) {
  const { project, config: c } = edit;
  const save = (next: WorkflowConfig, enabled?: boolean, delta?: number) => {
    saveSettings(store, edit, next, enabled, origin);
    ui.saved('Settings saved', delta);
  };
  const rows: Row[] = [
    { text: `Workflow · initial: ${c.initialStatus}`, open: () => ui.form(workflowForm(c, save)) },
    { text: project ? 'Board preferences' : 'Board & automation defaults',
      open: () => ui.form(preferenceForm(c, project ? undefined : edit.root.automation?.enabled === true, save)) },
  ];
  c.statuses.forEach((s, i) => {
    const count = statusCount(store, project, s.id);
    rows.push({ text: `${i + 1}. ${s.label ?? s.id} · ${s.id}${project ? ` · ${count} tickets` : ''}`,
      open: () => ui.form(form(`Edit status · ${s.id}`, [['Label', s.label ?? s.id], ['Color', s.color]], ([label, color]) => {
        if (!label.trim()) throw new Error('Label required');
        save({ ...c, statuses: c.statuses.map(v => v === s ? { ...s, label, color: color || undefined } : v) });
      })),
      move: delta => {
        if (!c.statuses[i + delta]) return;
        const statuses = [...c.statuses];
        statuses.splice(i, 1);
        statuses.splice(i + delta, 0, s);
        save({ ...c, statuses }, undefined, delta);
      },
      remove: () => {
        if (count) {
          ui.form(form(`Move ${count} tickets from ${s.id} (including archived)`, [['Destination ID'], ['Type MOVE to confirm']],
            ([to, confirm]) => {
              if (confirm !== 'MOVE') throw new Error('Type MOVE to confirm');
              emptyStatus(store, edit, s.id, to, count, origin);
              ui.saved('Moved tickets. Press d again to remove the empty status.');
            }));
        } else ui.confirm(`Remove empty status ${s.id}?`, () => save({ ...c, statuses: c.statuses.filter(v => v !== s) }));
      },
    });
  });
  rows.push({ text: '+ Add status', open: () => ui.form(form('New status', [['Stable ID'], ['Label'], ['Color']], ([id, label, color]) => {
    if (!/^[\w-]+$/.test(id)) throw new Error('Use a short status ID without spaces');
    save({ ...c, statuses: [...c.statuses, { id, label: label.trim() || id, color: color || undefined }] });
  })) });
  for (const kind of ['tasks', 'projects'] as const) {
    const fields = c.fields?.[kind] ?? {};
    const saveFields = (next: typeof fields) => save({ ...c, fields: { ...c.fields, [kind]: next } });
    for (const [key, field] of Object.entries(fields)) {
      rows.push({ text: `${kind} · ${key} (${field.type})`, open: () => ui.form(fieldForm(fields, saveFields, key)),
        remove: () => ui.confirm(`Remove ${key} definition? Values will be kept.`, () => {
          const next = { ...fields };
          delete next[key];
          saveFields(next);
        }) });
    }
    rows.push({ text: `+ Add field for ${kind}`, open: () => ui.form(fieldForm(fields, saveFields)) });
  }
  if (project) {
    const hooks = c.hooks ?? [];
    const newRule = () => ui.form(ruleEditor(store, project.id, c, undefined, save, ui.inspect));
    for (const hook of hooks) {
      const editor = () => ruleEditor(store, project.id, c, hook, save, ui.inspect);
      const controls = {
        edit: () => ui.form(editor()),
        preview: () => editor().preview!([definitionText(hook)]),
        remove: () => ui.confirm(`Remove ${hook.id ?? 'invalid rule'}?`, () => save({ ...c, hooks: hooks.filter(h => h !== hook) })),
      };
      const toggle = () => ui.confirm(`Turn ${hook.id} ${hook.enabled === true ? 'off' : 'on'}?`, () =>
        save({ ...c, hooks: hooks.map(h => h === hook ? { ...h, enabled: h.enabled !== true } : h) }));
      const rule = parseRule({ ...hook, enabled: true }, store.home);
      if (!rule) {
        rows.push({ ...controls, text: `Invalid hook · ${hook.id ?? '(missing ID)'} · ignored`, open: controls.edit });
        continue;
      }
      if (rule.action.type !== 'notify') {
        const approved = trusted(store, project.id, rule);
        const warning = rule.action.type === 'agent' ? 'Background agent · spends tokens and may edit files' :
          rule.action.type === 'prompt' ? 'Review prompt · may spend tokens and run tools' :
          rule.action.type === 'webhook' ? 'Review webhook · sends full event data' : 'Review command · runs as you';
        const preview = definitionText(rule);
        const change = () => {
          if (!approved) {
            const fresh = parseRule(hook, store.home);
            if (!fresh || signature(fresh) !== signature(rule) || settings(store, project).original !== edit.original) {
              throw new Error('Rule or template changed. Cancel, refresh and review again.');
            }
          }
          setTrust(store, project.id, rule, !approved, origin);
          ui.saved(approved ? 'Trust revoked' : 'Definition approved');
        };
        rows.push({ ...controls, toggle, text: `${rule.action.type} · ${rule.id} · ${hook.enabled === true ? 'on' : 'off'} · ${approved ? 'trusted' : 'needs approval'}`,
          open: () => approved ? ui.confirm(`Revoke trust for ${rule.id}?`, change) : hook.enabled !== true ?
            ui.saved('Press t to enable the rule before reviewing it') :
            ui.form(form(warning, [['Definition', preview, { multiline: true }], ['Type TRUST to approve']],
              ([definition, answer]) => {
                if (definition !== preview || answer !== 'TRUST') throw new Error('Leave the definition unchanged and type TRUST');
                change();
              })),
        });
        continue;
      }
      rows.push({ ...controls, toggle, text: `Notify · ${hook.id} · ${hook.enabled === true ? 'on' : 'off'}`, open: toggle });
    }
    rows.push({ text: '+ Automation rule · JSON', open: newRule, newRule });
    const choices = c.statuses.map(s => s.id);
    rows.push({ text: '+ Notify on status change', open: () => ui.form(form('Notification · requires global automation',
      [['Rule ID'], ['Destination', c.workflow?.review || choices[0], { choices }]], ([id, to]) => {
        const hook = { id, enabled: true, event: 'places:task.status_changed', when: { to }, action: { type: 'notify' } };
        if (!notificationRule(hook) || hooks.some(h => h.id === id)) throw new Error('Use a unique ID: letters, digits, - or _');
        save({ ...c, hooks: [...hooks, hook] });
      })) });
  }
  return rows;
}
