import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { DeliveredEvent } from '../../src/events.ts';

export default function probe(pi: ExtensionAPI) {
  const unsubscribe: (() => void)[] = [];
  pi.on('session_start', (_event, ctx) => {
    let moves = 0, outcomes = 0, creations = 0;
    let route = 'none', worker = 'none';
    const render = () => ctx.ui.setStatus('places-test', `m:${moves}/${route} h:${outcomes}/${worker} c:${creations}`);
    unsubscribe.push(pi.events.on('places:task.status_changed', raw => {
      const event = raw as DeliveredEvent;
      if (event.changes.status?.to === 'todo' && event.task?.key === 'RX-1') { moves++; route = event.delivery; }
      render();
    }), pi.events.on('places:task.created', () => { creations++; render(); }),
    pi.events.on('places:hook.completed', raw => {
      outcomes++;
      worker = (raw as DeliveredEvent).delivery;
      render();
    }));
    render();
  });
  pi.on('session_shutdown', () => { for (const off of unsubscribe.splice(0)) off(); });
}
