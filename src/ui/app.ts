import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { createProject, type Origin } from '../core.ts';
import type { Store } from '../database.ts';
import { type Project, projects, resolveProject, updateProject } from '../projects.ts';
import { settings } from '../settings.ts';
import { type Form, form, projectForm, controlValue, prepareForm } from './forms.ts';
import { controlJob, jobHistory } from '../jobs.ts';
import { createBoard } from './board.ts';
import { clean } from './cards.ts';
import { type Row, settingsRows } from './settings.ts';

export const pages = ['Board', 'Projects', 'Activity', 'Settings'] as const;
export type Page = typeof pages[number];

export async function showPlaces(ctx: ExtensionContext, store: Store, initialPage: Page, explicit: number | undefined,
  selected: (project: Project | undefined, override: number | undefined) => void) {
  const origin: Origin = { actor: 'user', source: 'ui', sessionId: ctx.sessionManager.getSessionId() };
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    let page = initialPage;
    let active: Project | undefined;
    let global = false;
    let jobs = false;
    let filter = '';
    let rows: Row[] = [];
    let message = '';
    let error = '';
    let focused = false;
    let dialog: Form | undefined;
    let confirmation: { question: string; action: () => void } | undefined;
    let help = false;
    const positions = new Map<string, number>();
    const location = () => `${page}:${page === 'Projects' ? filter : page === 'Settings' && global ? 'global' : active?.id}`;
    const index = () => positions.get(location()) ?? 0;
    function move(to: number) { positions.set(location(), Math.max(0, Math.min(rows.length - 1, to))); }
    const confirm = (question: string, action: () => void) => { confirmation = { question, action }; };
    const open = (value: Form) => { dialog = prepareForm(value, tui, theme); };
    const boards = new Map<number, ReturnType<typeof createBoard>>();
    let board: ReturnType<typeof createBoard> | undefined;
    function saved(note: string, delta = 0) {
      dialog = undefined;
      message = note;
      reload();
      move(index() + delta);
    }
    function choose(id?: number) {
      explicit = id;
      page = 'Board';
      global = false;
      saved(id ? 'Project selected' : 'Using directory selection');
      if (!active) { page = 'Projects'; reload(); }
    }
    function editProject(previous?: Project) {
      const fields = settings(store, previous).config.fields?.projects ?? {};
      open(projectForm(previous, fields, values => {
        if (previous) {
          updateProject(store, previous, values, origin);
          saved('Project saved');
        } else {
          const project = createProject(store, values, origin);
          filter = '';
          choose(project.id);
        }
      }));
    }
    let visible: Project[] = [];
    function reload() {
      rows = [];
      error = '';
      board = undefined;
      try {
        const all = projects(store);
        active = resolveProject(all, ctx.cwd, explicit);
        selected(active, explicit);
        if (page === 'Projects') {
          visible = all.filter(p => `${p.key} ${p.name} ${p.description}`.toLowerCase().includes(filter.toLowerCase()));
          const counts = store.db.prepare(`SELECT count(*) AS total, coalesce(sum(ready),0) AS ready FROM tasks
            WHERE projectid=? AND archived_at IS NULL`);
          rows = visible.map(p => {
            const summary = counts.get(p.id)!;
            return { text: `${p.id === active?.id ? '◆ ' : ''}${p.key} · ${p.name}   ${summary.total} tickets · ${summary.ready} ready`,
              open: () => choose(p.id), remove: () => confirm(`Archive ${p.name}?`, () => {
                updateProject(store, p, { archive: true }, origin);
                if (explicit === p.id) explicit = undefined;
                saved('Project archived');
              }) };
          });
        } else if (page === 'Settings') {
          const edit = settings(store, global ? undefined : active);
          if (edit.project) rows.push({ text: 'Project details & directory', open: () => editProject(edit.project) });
          rows.push(...settingsRows(store, edit, origin, { form: open, confirm, saved }));
        } else if (!active) {
          rows.push({ text: 'Choose a project first', open: () => { page = 'Projects'; reload(); } });
        } else if (page === 'Activity' && jobs) {
          const project = active;
          rows = jobHistory(store, project.id).map(j => {
            const state = String(j.state);
            const action = ['failed','ambiguous'].includes(state) ? 'retry' :
              ['pending','leased'].includes(state) || (state === 'running' && (j.action === 'command' || j.action === 'webhook' || j.action === 'agent')) ? 'cancel' : undefined;
            return {
              text: `#${j.id} ${state} · ${j.action} · ${j.hook_id} · ${project.key}-${j.number} · attempts ${j.attempts}${j.outcome ? ` · ${j.outcome}` : ''}`,
              open: action && (() => confirm(action === 'retry' ? `Retry #${j.id}? This may duplicate a side effect.` : `Cancel job #${j.id}?`, () => {
                controlJob(store, project.id, Number(j.id), action, origin);
                saved(`Job #${j.id}: ${action} requested`);
              })),
            };
          });
        } else if (page === 'Activity') {
          rows = store.db.prepare(`SELECT e.*, t.number FROM events e LEFT JOIN tasks t ON t.id=e.taskid
            WHERE e.projectid=? ORDER BY e.id DESC LIMIT 100`).all(active.id).map(e => ({
            text: `${new Date(Number(e.created_at)).toLocaleString()}  ${e.actor}  ${String(e.type).replace('places:', '')}${e.number ? ` · ${active!.key}-${e.number}` : ''}`,
          }));
        } else {
          const view = boards.get(active.id) ?? createBoard(store, active, origin, { open, confirm, saved });
          view.refresh();
          boards.set(active.id, view);
          board = view;
        }
        move(index());
      } catch (err) { error = String(err); }
    }
    const revision = () => store.db.prepare('PRAGMA data_version').get()?.data_version;
    let seen = revision();
    reload();
    const timer = setInterval(() => {
      if (!store.db.isOpen) { clearInterval(timer); return; }
      if ((page !== 'Board' && page !== 'Activity') || dialog || confirmation || board?.moving()) return;
      try {
        const next = revision();
        if (next === seen) return;
        seen = next;
        // A remote write can cause both a stale drop and a refresh in the
        // same frame. Keep the rejection visible until the next user action.
        const rejection = error;
        reload();
        error ||= rejection;
      } catch (e) { error = String(e); }
      tui.requestRender();
    }, 600);
    timer.unref();

    function handle(data: string) {
      const cancel = keys.matches(data, 'tui.select.cancel');
      const accept = keys.matches(data, 'tui.select.confirm');
      const tab = matchesKey(data, Key.tab), back = matchesKey(data, Key.shift('tab'));
      if (confirmation) {
        const action = confirmation.action;
        confirmation = undefined;
        if (matchesKey(data, 'y')) action();
        return;
      }
      if (help) { help = false; return; }
      if (dialog) {
        const current = dialog;
        error = '';
        const control = current.controls[current.index];
        if (cancel) {
          if (current.controls.some(c => controlValue(c) !== c.initial)) confirm('Discard changes?', () => { dialog = undefined; });
          else dialog = undefined;
        } else if (control.editor && accept) {
          control.editor.insertTextAtCursor('\n');
        } else if (matchesKey(data, Key.ctrl('s')) || (accept && current.index === current.controls.length - 1)) {
          current.save(current.controls.map(controlValue));
        } else if (tab || back || accept) {
          current.index = (current.index + (back ? -1 : 1) + current.controls.length) % current.controls.length;
        } else if (control.choices?.length && (matchesKey(data, Key.left) || matchesKey(data, Key.right))) {
          const options = control.choices;
          const i = options.indexOf(control.input.getValue());
          control.input.setValue(options[(i + (matchesKey(data, Key.left) ? -1 : 1) + options.length) % options.length]);
        } else (control.editor ?? control.input).handleInput(data);
        return;
      }
      message = '';
      if (board) {
        error = '';
        if (board.handle(data, accept, cancel, keys.matches(data, 'tui.select.up'), keys.matches(data, 'tui.select.down'))) return;
      }
      if (cancel) {
        if (page === 'Projects' && filter) { filter = ''; reload(); }
        else { clearInterval(timer); done(); }
      } else if (tab || back || matchesKey(data, Key.right) || matchesKey(data, Key.left)) {
        const direction = back || matchesKey(data, Key.left) ? -1 : 1;
        page = pages[(pages.indexOf(page) + direction + pages.length) % pages.length];
        reload();
      } else if (keys.matches(data, 'tui.select.up')) move(index() - 1);
      else if (keys.matches(data, 'tui.select.down')) move(index() + 1);
      else if (accept) rows[index()]?.open?.();
      else if (matchesKey(data, 'r')) reload();
      else if (data === '?' || matchesKey(data, 'h')) help = true;
      else if (page === 'Activity' && matchesKey(data, 'j')) { jobs = !jobs; move(0); reload(); }
      else if (page === 'Projects') {
        const p = visible[index()];
        if (matchesKey(data, 'n')) editProject();
        else if (matchesKey(data, 'e') && p) editProject(p);
        else if (matchesKey(data, 'a')) rows[index()]?.remove?.();
        else if (matchesKey(data, 'u')) choose();
        else if (data === '/' || matchesKey(data, 'f')) open(form('Search projects', [['Filter', filter]], ([v]) => {
          filter = v.trim(); saved('');
        }));
      } else if (page === 'Settings') {
        if (matchesKey(data, 'g')) { global = !global; reload(); }
        if (matchesKey(data, 'd')) rows[index()]?.remove?.();
        if (matchesKey(data, 'k')) rows[index()]?.move?.(-1);
        if (matchesKey(data, 'j')) rows[index()]?.move?.(1);
      }
    }

    return {
      get focused() { return focused; }, set focused(value: boolean) { focused = value; },
      dispose() { clearInterval(timer); },
      invalidate() { dialog?.controls.forEach(c => (c.editor ?? c.input).invalidate()); },
      handleInput(data: string) {
        try { handle(data); } catch (e) { error = e instanceof Error ? e.message : String(e); }
        tui.requestRender();
      },
      render(width: number) {
        const accent = (s: string) => theme.fg('accent', s);
        const dim = (s: string) => theme.fg('dim', s);
        const scope = page === 'Settings' && (global || !active) ? 'Global defaults' : active?.name ?? 'No project';
        const tabs = pages.map(p => p === page ? accent(`[${p}]`) : dim(p)).join('  ');
        const lines = [accent('◆ PLACES') + '  /  ' + clean(scope), width < 42 ? accent(`[${page}]`) + dim('  Tab: next') : tabs,
          dim('─'.repeat(width))];
        const hint = page === 'Projects' ? 'n New · e Edit · a Archive · f Find · u Auto'
          : page === 'Settings' ? 'g Scope · j/k Reorder · d Remove'
          : page === 'Activity' ? (jobs ? 'Jobs · j Events · Enter Cancel/Retry' : 'Events · j Jobs') : '↑↓ Browse · r Refresh';
        const height = Math.max(1, tui.terminal.rows - 14);
        let footer = `${hint} · Tab Page · h Help · Esc Close`;
        if (help) {
          lines.push('Tab / Shift+Tab   Switch pages', '↑ ↓   Navigate    Enter   Open or select', 'r   Reload data    Esc   Back or close',
            'Board: arrows / hjkl move · Space pick up/drop', 'n New · e Edit · t Ready · c Comment · f Filter',
            'a Archive/restore · x Archive list · v View all done',
            'Projects: n new, e edit, a archive, f search', 'u   Clear override and match directory',
            'Settings: g global/project, j/k reorder, d remove', 'Forms: Tab next, Ctrl+S save, Esc cancel');
          footer = 'Press any key to return';
        } else if (dialog) {
          lines.push(accent(clean(dialog.title)));
          const control = dialog.controls[dialog.index];
          const first = Math.max(0, dialog.index - height + 1);
          if (control.editor) {
            control.editor.focused = focused;
            lines.push(accent(clean(control.label)), ...control.editor.render(width));
          } else dialog.controls.slice(first, first + height).forEach((field, i) => {
            const chosen = i + first === dialog!.index;
            const prefix = truncateToWidth(clean(field.label), Math.max(1, Math.floor(width / 2))) + ': ';
            field.input.focused = chosen && focused;
            lines.push(chosen ? accent(prefix) + field.input.render(Math.max(1, width - visibleWidth(prefix)))[0]
              : dim(prefix) + clean(controlValue(field)));
          });
          footer = (control.editor ? 'Enter Newline · ' : control.choices ? '←→ Choose · ' : '') + 'Tab Next · Ctrl+S Save · Esc Cancel';
        } else if (board) {
          const view = board.render(theme, width, Math.max(5, tui.terminal.rows - 10));
          lines.push(...view.lines);
          footer = view.footer;
        } else {
          if (filter && page === 'Projects') lines.push(`Search: ${clean(filter)}`);
          if (!rows.length && !error) lines.push(page === 'Projects' ? (filter ? 'No matches' : 'No projects yet · n New project') : 'No activity yet');
          const first = Math.max(0, index() - height + 1);
          rows.slice(first, first + height).forEach((r, i) => lines.push(i + first === index() ?
            theme.bg('selectedBg', accent(`› ${clean(r.text)}`)) : `  ${clean(r.text)}`));
          if (page === 'Projects' && visible[index()]) {
            const p = visible[index()];
            lines.push('', clean(p.description), dim(clean(p.directory ?? 'No directory')));
          }
        }
        if (error) lines.push(...wrapTextWithAnsi(clean(error), Math.max(1, width)).slice(-3).map(s => theme.fg('error', s)));
        else if (message) lines.push(theme.fg('success', message));
        if (confirmation) lines.push(theme.fg('warning', clean(confirmation.question)), 'y Yes · n No');
        else lines.push(dim(footer));
        return lines.map(line => truncateToWidth(line, width));
      },
    };
  });
}
