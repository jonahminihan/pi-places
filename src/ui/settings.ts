import type { WorkflowConfig } from '../config.ts';
import type { Store } from '../database.ts';
import type { Origin } from '../core.ts';
import { emptyStatus, saveSettings, statusCount, type Settings } from '../settings.ts';
import { fieldForm, form, preferenceForm, workflowForm, type Form } from './forms.ts';

export interface Row {
  text: string;
  open?: () => void;
  remove?: () => void;
  move?: (direction: number) => void;
}
export function settingsRows(store: Store, edit: Settings, origin: Origin, ui: {
  form: (dialog: Form) => void; confirm: (question: string, action: () => void) => void;
  saved: (message: string, delta?: number) => void;
}) {
  const { project, config: c } = edit;
  const save = (next: WorkflowConfig, enabled?: boolean, delta?: number) => {
    saveSettings(store, edit, next, enabled);
    ui.saved('Settings saved', delta);
  };
  const rows: Row[] = [
    { text: `Workflow · initial: ${c.initialStatus}`, open: () => ui.form(workflowForm(c, save)) },
    { text: project ? 'Board preferences' : 'Board & automation defaults',
      open: () => ui.form(preferenceForm(c, project ? undefined : !!edit.root.automation?.enabled, save)) },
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
  return rows;
}
