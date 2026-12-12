import { getMarkdownTheme, type Theme } from '@earendil-works/pi-coding-agent';
import { Key, Markdown, matchesKey, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { boardColumns, type Card, type Column, noFilter, saveTicket, ticketsFor } from '../board.ts';
import { currentClaim } from '../claims.ts';
import type { Origin } from '../core.ts';
import type { Store } from '../database.ts';
import { dependencies } from '../dependencies.ts';
import type { Project } from '../projects.ts';
import { settings } from '../settings.ts';
import { addComment, getTask, listComments, taskHistory, type Ticket, updateTask, VersionConflict } from '../tickets.ts';
import { clean, renderColumns } from './cards.ts';
import { filterForm, form, ticketForm, type Form } from './forms.ts';

interface BoardUI {
  open: (form: Form) => void;
  confirm: (question: string, action: () => void) => void;
  saved: (message: string) => void;
}

function details(store: Store, ticket: Ticket) {
  const links = dependencies(store, ticket.id);
  const claim = currentClaim(store, ticket.id);
  const comments = listComments(store, ticket.id);
  const history = taskHistory(store, ticket.id).reverse();
  const actions = history.filter(event => /^places:(agent|hook|claim)\./.test(event.type));
  const markdown = (text: string) => new Markdown(text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''), 0, 0, getMarkdownTheme());
  const description = markdown(ticket.description || '_No description_');
  const thread = comments.map(c => ({ author: clean(String(c.author)), date: new Date(Number(c.created_at)), body: markdown(String(c.body)) }));
  return (width: number, theme: Theme) => {
    const accent = (s: string) => theme.fg('accent', s);
    const wrap = (s: string) => wrapTextWithAnsi(clean(s), width);
    const lines = [accent(`${ticket.key} · ${clean(ticket.status)} · ${ticket.ready ? 'Ready' : 'Not ready'} · v${ticket.version}`),
      ...wrap(ticket.name).map(line => theme.bold(line))];
    if (ticket.blocked) lines.push(...wrap(`BLOCKED: ${ticket.blocked_reason}`).map(s => theme.fg('error', s)));
    if (claim) lines.push(...wrap(`Claimed by ${claim.owner} until ${new Date(Number(claim.expires_at)).toLocaleString()}`));
    for (const [label, items] of [['Requires', links.requires], ['Blocks', links.blocks]] as const) {
      if (items.length) lines.push(...wrap(`${label}: ${items.map(r => `${r.key} (${r.status})`).join(', ')}`));
    }
    if (links.blockers.length) lines.push(theme.fg('warning', `Waiting on ${links.blockers.map(b => b.key).join(', ')}`));
    lines.push('', ...description.render(width));
    for (const [key, value] of Object.entries(ticket.properties)) lines.push(...wrap(`${key}: ${JSON.stringify(value)}`));
    lines.push('', accent(`Comments · ${thread.length}`));
    for (const c of thread) lines.push(theme.fg('dim', `${c.author} · ${c.date.toLocaleString()}`), ...c.body.render(width));
    if (actions.length) {
      lines.push('', accent('Agent & automation activity'));
      for (const event of actions.slice(0, 10)) lines.push(...wrap(`${event.actor} · ${event.type.slice(7)} · ${new Date(event.created_at).toLocaleString()}`));
    }
    lines.push('', accent('History'));
    for (const event of history) {
      const transition = event.type.endsWith('.status_changed') ? ` ${event.changes.before.status} → ${event.changes.after.status}` : '';
      lines.push(...wrap(`${new Date(event.created_at).toLocaleString()} ${event.actor} · ${event.type.slice(7)}${transition}`));
    }
    return lines;
  };
}

export function createBoard(store: Store, project: Project, origin: Origin, ui: BoardUI) {
  let config = settings(store, project).config;
  let columns: Column[] = [];
  let column = 0;
  let filter = noFilter;
  const selected = new Map<string, number>();
  const col = () => columns[column];
  const position = () => selected.get(col().id) ?? 0;
  let moving: { card: Card; original: Map<string, number> } | undefined;
  let browse: { status?: string; index: number; filter: typeof noFilter; result: ReturnType<typeof ticketsFor> } | undefined;
  let detail: { ticket: Ticket; render: ReturnType<typeof details>; offset: number } | undefined;
  const current = () => browse ? browse.result.cards[browse.index] : col().cards[position()];
  const archived = () => !!browse && browse.status === undefined;
  function show(id: number, offset = 0) {
    const ticket = getTask(store, id);
    detail = { ticket, render: details(store, ticket), offset };
  }
  function list(status?: string, page = 0, search = noFilter, keep?: number) {
    const result = ticketsFor(store, project, config, status, search, page);
    const index = Math.max(0, result.cards.findIndex(c => c.id === keep));
    browse = { status, result, index, filter: search };
  }
  function refresh() {
    if (moving) return; // Freeze the drop anchors; the write service checks them at commit.
    const previous = col()?.id;
    const focus = new Map(columns.map(c => [c.id, c.cards[selected.get(c.id) ?? 0]?.id]));
    config = settings(store, project).config;
    columns = boardColumns(store, project, config, filter);
    column = Math.max(0, columns.findIndex(c => c.id === previous));
    for (const c of columns) {
      const found = c.cards.findIndex(item => item.id === focus.get(c.id));
      selected.set(c.id, found >= 0 ? found : Math.max(0, Math.min(c.cards.length - 1, selected.get(c.id) ?? 0)));
    }
    if (browse) list(browse.status, browse.result.current, browse.filter, current()?.id);
    if (detail) show(detail.ticket.id, detail.offset);
  }
  function focus(ticket: Ticket) {
    const target = columns.findIndex(c => c.id === ticket.status);
    if (target < 0) return;
    column = target;
    const i = col().cards.findIndex(t => t.id === ticket.id);
    selected.set(ticket.status, Math.max(0, i));
  }
  function finish(ticket: Ticket, note: string) {
    if (ticket.archived_at !== null || archived() || (browse && browse.status !== ticket.status)) detail = undefined;
    if (browse && browse.status !== ticket.status && ticket.archived_at === null) browse = undefined;
    ui.saved(note);
    focus(ticket);
  }
  function edit(ticket?: Ticket) {
    const requires = ticket ? dependencies(store, ticket.id).requires.map(r => String(r.key)) : [];
    ui.open(ticketForm(config, ticket?.status ?? col().id, ticket, requires, draft => {
      try {
        const saved = saveTicket(store, project, draft, origin, ticket && { ticket, requires });
        finish(saved, `Saved ${saved.key}`);
      } catch (err) {
        if (err instanceof VersionConflict || (err instanceof Error && err.message.startsWith('Dependencies changed'))) {
          ui.confirm('Ticket changed. Discard draft and reload?', () => {
            ui.saved('Reloaded latest version');
            if (ticket) show(ticket.id);
          });
        } else throw err;
      }
    }));
  }
  function step(delta: number) {
    if (detail) detail.offset = Math.max(0, detail.offset + delta);
    else if (browse) browse.index = Math.max(0, Math.min(browse.result.cards.length - 1, browse.index + delta));
    else {
      const slots = col().cards.filter(t => t.id !== moving?.card.id).length;
      const last = moving ? (col().completed ? 0 : slots) : slots - 1;
      selected.set(col().id, Math.max(0, Math.min(last, position() + delta)));
    }
  }
  function horizontal(delta: number) {
    if (detail) return;
    if (browse) {
      list(browse.status, browse.result.current + delta, browse.filter);
      return;
    }
    column = Math.max(0, Math.min(columns.length - 1, column + delta));
    step(0);
  }
  function pickup(card: Card) {
    if (filter.query || filter.mode !== 'all') throw new Error('Clear filters with Esc before moving cards');
    moving = { card, original: new Map(selected) };
    step(0);
  }
  function cancelMove() {
    if (!moving) return;
    for (const [id, i] of moving.original) selected.set(id, i);
    column = columns.findIndex(c => c.id === moving!.card.status);
    moving = undefined;
  }
  function drop(card: Card) {
    const dest = col();
    if (dest.id === card.status && (dest.completed || position() === moving?.original.get(dest.id))) {
      cancelMove();
      ui.saved('Position unchanged');
      return;
    }
    const anchor = dest.cards.filter(t => t.id !== card.id)[position()];
    const patch = dest.completed ? { status: dest.id } : { status: dest.id, beforeId: anchor?.id ?? null };
    cancelMove();
    try {
      const task = updateTask(store, card.id, card.version, patch, origin);
      finish(task, task.version === card.version ? 'Position unchanged' : `Moved ${card.key}`);
    } catch (err) { refresh(); throw err; }
  }
  function handle(data: string, accept: boolean, cancel: boolean, up: boolean, down: boolean) {
    const is = (key: Parameters<typeof matchesKey>[1]) => matchesKey(data, key);
    if (cancel) {
      if (moving) { cancelMove(); refresh(); }
      else if (detail) detail = undefined;
      else if (browse) browse = undefined;
      else if (filter.query || filter.mode !== 'all') { filter = noFilter; refresh(); }
      else return false;
      return true;
    }
    if (up || is('k')) step(-1);
    else if (down || is('j')) step(1);
    else if (is(Key.left) || is('h')) horizontal(-1);
    else if (is(Key.right) || is('l')) horizontal(1);
    else if (moving) {
      if (is(Key.space) || accept) drop(moving.card);
    } else if (!detail && (data === '/' || is('f'))) {
      ui.open(filterForm(browse?.filter ?? filter, value => {
        if (browse) list(browse.status, 0, value);
        else filter = value;
        ui.saved('');
      }));
    } else if (!detail && !browse && is('v') && col().completed) list(col().id);
    else if (!detail && !browse && is('x')) list();
    else if (!detail && !browse && is('n')) edit();
    else if (is('r')) refresh();
    else {
      const item = detail?.ticket ?? current();
      if (!item) return !!browse || !!detail;
      if (accept && !detail) show(item.id);
      else if (is(Key.space) && !detail && !browse) pickup(item);
      else if (is('a')) {
        const restore = archived();
        ui.confirm(`${restore ? 'Restore' : 'Archive'} ${item.key}?`, () => {
          const updated = updateTask(store, item.id, item.version, { archived: !restore }, origin);
          finish(updated, `${restore ? 'Restored' : 'Archived'} ${item.key}`);
        });
      } else if (!archived() && is('e')) edit(detail?.ticket ?? getTask(store, item.id));
      else if (!archived() && is('c')) {
        ui.open(form(`Comment on ${item.key}`, [['Markdown', '', { multiline: true }]], ([body]) => {
          addComment(store, item.id, body, origin);
          ui.saved('Comment added');
          show(item.id);
        }));
      } else if (!archived() && is('t')) {
        finish(updateTask(store, item.id, item.version, { ready: !item.ready }, origin), 'Readiness updated');
      } else return !!detail || !!browse;
    }
    return true;
  }
  function render(theme: Theme, width: number, height: number) {
    if (detail) {
      const lines = detail.render(Math.max(1, width), theme);
      detail.offset = Math.min(detail.offset, Math.max(0, lines.length - height));
      return { lines: lines.slice(detail.offset, detail.offset + height),
        footer: archived() ? 'a Restore · ↑↓ Scroll · Esc Back' : 'e Edit · c Comment · t Ready · a Archive · ↑↓ Scroll · Esc Back' };
    }
    if (browse) {
      const { result, index } = browse;
      const first = Math.max(0, index - height + 2);
      const lines = [theme.fg('accent', `${archived() ? 'Archive' : `Completed · ${clean(browse.status!)}`} · ${result.total} tickets · Page ${result.current + 1}/${result.last + 1}`)];
      result.cards.slice(first, first + height - 1).forEach((c, i) => {
        const text = clean(`${c.key}  ${c.name}`);
        lines.push(i + first === index ? theme.fg('accent', `› ${text}`) : `  ${text}`);
      });
      return { lines, footer: `←→ Pages · f Find · Enter View · ${archived() ? 'a Restore' : 'e Edit / reopen'} · Esc Back` };
    }
    return { lines: renderColumns(theme, width, height, config, columns, column, selected, filter, moving?.card),
      footer: moving ? '↑↓ Position · ←→ Column · Space/Enter Drop · Esc Cancel' : 'Space Move · n New · Enter View · e Edit · f Find · ? Help · Tab Page' };
  }
  return { refresh, render, handle, moving: () => !!moving };
}
