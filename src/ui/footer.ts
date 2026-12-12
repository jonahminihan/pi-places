import { FooterComponent, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Container, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

// Keep Pi's own token accounting, subscription, model routing and other statuses.
// setFooter removes the original before calling its factory, so use a zero-row
// widget to find the mounted native component first. Never replace a custom one.
export function projectFooter() {
  let label = '◆ No project';
  let redraw: (() => void) | undefined;
  function mount(ctx: ExtensionContext) {
    if (ctx.mode !== 'tui' || redraw) return;
    let native: FooterComponent | undefined;
    ctx.ui.setWidget('places:footer-probe', tui => {
      for (const child of tui.children) {
        if (!(child instanceof Container)) continue;
        native = child.children.find(c => c instanceof FooterComponent);
        if (native) break;
      }
      return { render: () => [], invalidate() {} };
    });
    ctx.ui.setWidget('places:footer-probe', undefined);
    const original = native;
    if (!original) return;
    ctx.ui.setFooter((tui, theme) => {
      redraw = () => tui.requestRender();
      return {
        dispose() { redraw = undefined; },
        invalidate() { original.invalidate(); },
        render(width) {
          const lines = [...original.render(width)];
          const stats = lines[1];
          const gap = stats?.match(/ {7,}/);
          if (!gap) return [...lines, truncateToWidth(label, width)];
          const room = gap[0].length;
          const project = truncateToWidth(label, room - 4);
          lines[1] = stats.slice(0, gap.index) + ' '.repeat(room - visibleWidth(project) - 2) +
            theme.fg('accent', project) + theme.fg('dim', '  ' + stats.slice(gap.index! + room));
          return lines;
        },
      };
    });
  }
  function update(ctx: ExtensionContext, name?: string) {
    if (!ctx.hasUI) return;
    label = `◆ ${name?.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') ?? 'No project'}`;
    if (redraw) redraw();
    else ctx.ui.setStatus('places', label);
  }
  return { mount, update };
}
