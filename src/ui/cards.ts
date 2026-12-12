import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { Card, Column, Filter } from '../board.ts';
import type { WorkflowConfig } from '../config.ts';

export const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const fit = (text: string, width: number) => {
  const clipped = truncateToWidth(text, width);
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
};
const palette = new Map<string, ThemeColor>([
  ['gray', 'dim'], ['blue', 'accent'], ['yellow', 'warning'], ['green', 'success'], ['red', 'error'], ['magenta', 'mdHeading'],
]);

export function renderColumns(theme: Theme, width: number, height: number, config: WorkflowConfig,
  columns: Column[], column: number, selected: Map<string, number>, filter: Filter, moving?: Card) {
  const count = Math.min(columns.length, Math.max(1, Math.floor((width + 1) / 24)));
  const start = Math.max(0, Math.min(column - Math.floor(count / 2), columns.length - count));
  const size = Math.max(5, Math.floor((width + 1) / count) - 1);
  const current = columns[column];
  const dim = (s: string) => theme.fg('dim', s);
  const accent = (s: string) => theme.fg('accent', s);
  const caption = [`${start ? '◀ ' : ''}${column + 1}/${columns.length} ${clean(current.label)}`,
    current.completed ? 'v View all' : '', filter.query, filter.mode === 'all' ? '' : filter.mode].filter(Boolean).join(' · ');
  const result = [dim(clean(caption) + (start + count < columns.length ? ' ▶' : ''))];
  if (moving) {
    const span = Math.max(1, width - 4);
    const title = truncateToWidth(` MOVING ${moving.key} → ${clean(current.label)} `, span);
    const state = truncateToWidth(` ${moving.ready ? 'Ready' : 'Not ready'}${moving.blocked ? ' · BLOCKED' : ''} `, span);
    const preview = (s: string) => accent('║ ') + fit(s, span) + accent(' ║');
    result.push(accent(`╔═${title}${'═'.repeat(span - visibleWidth(title))}═╗`),
      preview(theme.bold(clean(moving.name))),
      ...wrapTextWithAnsi(clean(moving.description || 'No description'), span).slice(0, 2).map(preview),
      accent(`╚═${state}${'═'.repeat(span - visibleWidth(state))}═╝`));
  }
  const room = Math.max(4, height - result.length - 1);
  const cardHeight = room >= 10 ? 5 : 4;
  const perColumn = Math.max(1, Math.floor(room / cardHeight));
  const stacks = columns.slice(start, start + count).map((col, offset) => {
    const active = offset + start === column;
    const n = col.completed && col.total > 20 ? `20 of ${col.total}` : String(col.total);
    const title = fit(clean(col.label), Math.max(1, size - visibleWidth(n) - 1)) + ` ${n}`;
    const heading = theme.fg(palette.get(col.color ?? '') ?? (active ? 'accent' : 'text'), theme.bold(title));
    const lines = [active ? theme.bg('selectedBg', heading) : heading];
    const cards: (Card | null)[] = col.cards.filter(t => t.id !== moving?.id);
    const index = selected.get(col.id) ?? 0;
    if (active && moving) cards.splice(index, 0, null);
    const top = Math.max(0, index - perColumn + 1);
    const inner = size - 2;
    const textWidth = Math.max(1, inner - 2);
    for (const [i, card] of cards.slice(top, top + perColumn).entries()) {
      const focused = active && top + i === index;
      if (!card) {
        lines.push(accent(fit('━━ DROP HERE ━━', size)));
        continue;
      }
      const border = card.blocked ? (s: string) => theme.fg('error', s) : focused ? accent : dim;
      const key = config.board?.showIds === false ? '' : card.key;
      const ready = config.board?.showReady === false ? '' : card.ready ? '●' : '○';
      const flags = [card.blocked ? 'BLOCKED' : '', ready, key].filter(Boolean).join(' ');
      const line = (value: string) => border(focused ? '║ ' : '│ ') + fit(clean(value), textWidth) + border(focused ? ' ║' : ' │');
      const fields = Object.entries(config.fields?.tasks ?? {}).filter(([k, f]) => f.showOnCard && k in card.properties)
        .map(([k, f]) => `${f.label ?? k}: ${typeof card.properties[k] === 'string' ? card.properties[k] : JSON.stringify(card.properties[k])}`);
      const name = wrapTextWithAnsi(clean(card.name), textWidth);
      const badge = flags ? truncateToWidth(` ${flags} `, inner) : '';
      const rule = (focused ? '═' : '─').repeat(inner - visibleWidth(badge));
      const topLine = (focused ? '╔' : '╭') + badge + rule + (focused ? '╗' : '╮');
      lines.push(border(topLine), line(name[0] ?? ''));
      const info = [card.owner ? `⚙ ${card.owner}` : '', ...fields].filter(Boolean);
      const extra = [...name.slice(1), ...info, card.description].filter(Boolean);
      for (let j = 0; j < cardHeight - 3; j++) {
        const last = j === cardHeight - 4;
        lines.push(line(last && extra.length > j + 1 ? extra.slice(j).join(' · ') : extra[j] ?? ''));
      }
      lines.push(border(focused ? `╚${'═'.repeat(inner)}╝` : `╰${'─'.repeat(inner)}╯`));
    }
    if (!cards.length) lines.push(dim('  Empty'));
    if (cards.length > perColumn) lines.push(dim(`${top ? '↑ ' : ''}${top + 1}–${Math.min(top + perColumn, cards.length)} / ${cards.length}${top + perColumn < cards.length ? ' ↓' : ''}`));
    return lines;
  });
  for (let i = 0; i < Math.max(...stacks.map(s => s.length)); i++) result.push(stacks.map(s => fit(s[i] ?? '', size)).join(' '));
  return result;
}
