# Places event API (version 1)

Places bridges committed SQLite events to Pi's **local** extension bus. Notifications are available even when configured automation is disabled. Load [the sample listener](../examples/status-listener.ts) from this checkout with `pi -e . -e ./examples/status-listener.ts`. Move a ticket in the board; the listener adds a footer message in each live Pi session where it is loaded. No model or external service is needed.

## Subscribe

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { DeliveredEvent } from '../src/events.ts'; // relative to examples/

export default function (pi: ExtensionAPI) {
  const off = pi.events.on('places:task.status_changed', raw => {
    const e = raw as DeliveredEvent;
    if (e.version !== 1 || !e.task || !e.changes.status) return;
    if (e.delivery !== 'local') return; // optional: ignore other runtimes
    // e.task.key, e.changes.status.from, e.changes.status.to
  });
  pi.on('session_shutdown', () => off());
}
```

Treat event data as untrusted. Never interpolate ticket data into a shell command. Pi listeners are arbitrary installed extension code, not subject to the configured automation switch. Use a notification listener for refreshes or local presentation, not as a durable job worker.

## Envelope

Example status transition (before/after snapshots shortened):

```json
{
  "id": 28, "version": 1, "type": "places:task.status_changed", "timestamp": 1800000000000,
  "project": { "id": 1, "key": "PL" }, "task": { "id": 5, "key": "PL-3" },
  "actor": "user", "source": "ui", "sessionId": "session-a", "runtimeId": "runtime-a",
  "delivery": "local", "parentEventId": null,
  "changes": {
    "before": { "status": "todo", "version": 3 },
    "after": { "status": "inprogress", "version": 4 },
    "status": { "from": "todo", "to": "inprogress" }
  }
}
```

IDs are scoped to a Places database. Time is epoch milliseconds. Task and project identifiers stay separate from internal IDs. `task` is null for project events. `changes.before` and `changes.after` describe the affected entity, not necessarily a ticket: comments, claims and dependency links have their own shapes. Missing sides are null. `changes.status` appears only on actual transitions. The event schema version is not the ticket version. Non-Pi producers may have null runtime or session IDs.

## Channels

Prefix each name with `places:`. Subscribe to exact names; there is no wildcard.

| Entity | Suffixes |
|---|---|
| `project.` | `created`, `updated`, `archived`, `config_changed` |
| `task.` | `created`, `updated`, `ready_changed`, `status_changed`, `reordered`, `blocked`, `unblocked`, `archived`, `restored` |
| `comment.` | `created` |
| `dependency.` | `added`, `removed` |
| `claim.` | `acquired`, `heartbeat`, `released`, `expired` |
| `agent.` | `started`, `progress`, `completed`, `failed`, `canceled`, `ambiguous` |
| `hook.` | `started`, `completed`, `failed`, `canceled`, `ambiguous`, `retry_requested` |

Background agents emit `agent.started` after claiming a ticket. `agent.progress` carries `jobId`, `turns` and `tools`; terminal events carry the job ID, hook ID, action, attempt, state and brief outcome. A canceled or failed job may not have reached startup. The ticket thread receives the agent's public report as a separate comment, not part of the hook outcome. These events reference the triggering event via `parentEventId`.

`places:project.selected` is **session-local only**, not persisted to the shared event log. Its payload is `{version, runtimeId, sessionId, projectId, delivery:'local'}`. Null project ID clears the explicit selection. `project.config_changed` reports changed section names from a project Settings save, not credentials or raw hook definitions. Direct edits to JSON files and global defaults do not generate this event.

## Delivery guarantees

- Each running Places instance starts at the current event ID, then reads committed events in ascending ID order in batches of up to 100, roughly every 400 ms. Local commands and tools also request a drain. Local and remote events share a cursor, avoiding duplicate local echoes. `delivery` compares the writer's runtime UUID with this instance, not the project currently selected.
- A listener may see events for **any project** in this database. Filter by project key and channel. Separate handler promises may finish out of order. Use event IDs for deduplication and `places_history` to inspect missed ticket events. Notifications are best effort: there is no startup replay and a failed listener is not retried.
- A rollback emits nothing. Ticket creation never invents a transition. Same-status edits, comments, canceled moves and reorders do not emit status changes. Compound edits may produce several distinct events.
- Separate from delivery, [configured jobs](automation.md) are inserted once per matching event/rule inside the write transaction. Starting another listener never enqueues old work. Hook outcomes reference the triggering event. In-process listener-originated writes preserve ancestry when the same Places module context is used. External programs must not assume automatic ancestry propagation.
