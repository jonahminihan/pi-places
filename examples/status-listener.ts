import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { DeliveredEvent } from '../src/events.ts';

// Load alongside Places with pi -e . -e ./examples/status-listener.ts
export default function listener(pi: ExtensionAPI) {
  let unsubscribe: (() => void) | undefined;
  pi.on('session_start', (_event, ctx) => {
    unsubscribe?.();
    unsubscribe = pi.events.on('places:task.status_changed', raw => {
      const event = raw as DeliveredEvent;
      if (!ctx.hasUI || event.version !== 1 || !event.task || !event.changes.status) return;
      const { from, to } = event.changes.status;
      const text = `${event.task.key} · ${from} → ${to} (${event.delivery})`;
      ctx.ui.setStatus('places-last-move', text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '));
    });
  });
  pi.on('session_shutdown', (_event, ctx) => {
    unsubscribe?.();
    if (ctx.hasUI) ctx.ui.setStatus('places-last-move', undefined);
  });
}
