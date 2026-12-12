import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { placesHome } from './config.ts';
import { openStore, type Store } from './database.ts';
import { eventCursor, type DeliveredEvent } from './events.ts';
import type { AgentRunner } from './agent.ts';
import type { PromptTarget } from './prompt.ts';
import { deliverAction, deliverAgent, deliverNext, deliverPrompt } from './jobs.ts';

interface BridgeOptions {
  emit: (event: DeliveredEvent) => void;
  notify?: (message: string) => void;
  prompt?: PromptTarget;
  agent?: AgentRunner;
  report: (error: unknown) => void;
}

// Session-scoped read connection. A new home can appear after session_start,
// so keep a zero cursor in that case rather than skipping its first events.
export async function startBridge(runtimeId: string, options: BridgeOptions) {
  const home = placesHome();
  const exists = () => existsSync(join(home, 'places.db'));
  let store: Store | undefined;
  let drain: (() => void) | undefined;
  let busy = false, stopped = false, reported = false;
  const shutdown = new AbortController();
  const running = new Map<string, Promise<void>>();
  if (exists()) {
    store = await openStore(home, runtimeId);
    drain = eventCursor(store, options.emit);
  }
  async function poll() {
    if (stopped || busy) return;
    busy = true;
    try {
      if (!store) {
        if (!exists()) return;
        const opened = await openStore(home, runtimeId);
        if (stopped) { opened.db.close(); return; }
        store = opened;
        drain = eventCursor(store, options.emit, 0);
      }
      drain!();
      if (options.prompt) deliverPrompt(store, options.prompt);
      if (options.notify) {
        deliverNext(store, options.notify);
        if (options.agent && !running.has('agent')) running.set('agent', deliverAgent(store, shutdown.signal, options.agent)
          .catch(options.report).finally(() => { running.delete('agent'); }));
        for (const kind of ['command','webhook'] as const) {
          if (!running.has(kind)) running.set(kind, deliverAction(store, kind, shutdown.signal)
            .catch(options.report).finally(() => { running.delete(kind); }));
        }
      }
      reported = false;
    } catch (err) {
      if (!reported) options.report(err);
      reported = true;
    } finally { busy = false; }
  }
  const timer = setInterval(poll, 400);
  timer.unref();
  return {
    poll,
    async close() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      shutdown.abort();
      await Promise.all(running.values());
      try { drain?.(); } finally { store?.db.close(); }
    },
  };
}
