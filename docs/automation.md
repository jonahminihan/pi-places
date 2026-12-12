# Places automation

Automation is off by default. The built-in `notify` rule displays a local Pi notice without a model, network request or shell. Extension listeners are independent; see [event API](events.md).

## First rule: notify when a ticket reaches review

1. Select a project. In `/places settings`, choose **+ Notify on status change**, set ID `review-needed`, choose the review status ID with ←/→, then Ctrl+S. Enter on an existing notification toggles it with confirmation; `d` removes it.
2. Press `g` for Global defaults, select **Board & automation defaults**, set **Automation enabled** to `true`, then save. This global switch applies to all projects, including already configured rules. Review them before enabling it.
3. Move an existing ticket into review. One active interactive Pi session receives the notice. All sessions can see the job outcome in `/places activity`. Press `j` to switch between events and jobs. Creating a ticket directly in review does not match this rule.
4. To stop all configured automation, set **Automation enabled** to `false` in Global defaults and save. To stop one rule, highlight it in project Settings and press `t` to disable it.

Equivalent JSON inside `~/.places/projects/<numeric-id>/config.json` (merge the `hooks` array, don't replace other settings):

```json
{
  "hooks": [{
    "id": "review-needed", "enabled": true,
    "event": "places:task.status_changed",
    "when": { "to": "review" },
    "action": { "type": "notify" }
  }]
}
```

In `~/.places/config.json` set `automation.enabled` to the boolean `true`. `PLACES_HOME` overrides this directory. Rules are read at mutation time, not replayed when a config changes. The manual board continues working with automation off.

## Edit and test a rule without running it

Open project Settings (`/places settings`; `g` switches scope). The global switch lives in Global defaults; rules belong to individual projects.

| Key | Action |
|---|---|
| `n` | Create a disabled notification draft. Replace the JSON with any single rule from this guide. |
| `e` | Edit the selected rule as JSON. Use the raw `template` filename, not the resolved preview text. |
| `Ctrl+P` in editor | Validate and dry-run the unsaved draft. `Esc` returns to the same editor. |
| `Ctrl+S` | Save after validation. A stale project config must be refreshed before retrying. |
| `p` on a rule | Dry-run its saved definition. Use arrows or Page Up/Down to browse. |
| `t` / `d` | Toggle or remove the rule after confirmation. |
| `Enter` | Review or revoke approval, or toggle a notification. Enabling is separate from approval. |

Dry runs inspect up to **100 recent events of the chosen type in this project**. They use the same filters and recursion checks as live matching, but ignore the switches and trust gates so you can test disabled drafts. The preview shows those gates separately, matching event IDs and ticket keys, and the resolved definition. No jobs are created, no credentials resolved, no ticket claims acquired and no actions dispatched. Previously queued work can still run independently. A match is not a guarantee of delivery: ticket readiness, session routing, workspace, provider and network availability are checked at execution time. If there are no example events yet, leave the rule disabled and make a representative change on a test ticket, then preview again.

## Stop work safely

Use **Settings** for an immediate stop. Saving the global switch as `false` cancels queued and reserved jobs across all projects and requests cancellation of running work. Disabling, removing or changing one rule applies that stop to its superseded jobs only. Revoking approval does the same for the approved definition. Re-enabling or reapproving before the next poll does **not** revive canceled work. Check Activity → Jobs for final outcomes. A Markdown template or project file changed during the approval dialog must be refreshed and reviewed again.

Direct file edits are different: workers recheck global enablement and the approved definition before delivery and while monitoring longer jobs, but do not watch every intermediate filesystem change. A brief off/on change made outside Settings can go unnoticed. Do not use it as an emergency stop.

Cancellation cannot recall submitted prompts, undo an external effect, guarantee that a provider stops billing, or disable independent third-party `pi.events` listeners. Inspect actual effects before retrying. Closing the last interactive Pi stops workers but does not clear queued jobs; disable automation in Settings first if they should not run on restart.

## Matching

Both switches must be explicitly true. Give rules unique IDs of 1–80 letters, digits, `_` or `-`. Use a single exact `places:task.*` event from the [catalog](events.md). To include creation, add a separate rule for `places:task.created`. All `when` criteria must match. Example:

```json
{
  "from": ["todo", "inprogress"], "to": "review", "ready": true,
  "actor": "user", "source": ["ui", "command"],
  "properties": { "priority": ["high", "critical"], "urgent": true }
}
```

`from` and `to` match previous and new status **IDs**, not labels. `actor` and `source` are exact strings or arrays of alternatives. Sources include `ui`, `command` and `tool`; the latter is for agent tools. `ready` and property filters match the post-event snapshot. A property filter is a scalar or list of allowed scalar values for a top-level key. Omit `when` for an unrestricted match on the chosen event. Unknown filters and unsupported actions are not executed. Duplicate active IDs disable matching for the project.

## Local command hooks

A command runs with **your OS permissions**, not in a sandbox. Use a trusted executable and scripts in a directory that untrusted code cannot change. The definition fingerprint covers the rule (including filters, executable path, literal arguments and retry policy), **not the contents of referenced files**. Changing a script in place changes what runs. Never point an approved rule at a script from an untrusted checkout. Do not put credentials in arguments or config. Keep the Places database and home private: anyone with write access to the database can change trust records.

1. In a test project, add this rule to the project `hooks` array. Replace both paths with full paths on your machine. `node -p process.execPath` prints the executable path; use doubled backslashes or forward slashes in Windows JSON. The [Node example](../examples/record-event.mjs) only appends the idempotency key, ticket key and event type to `hooks/demo-events.jsonl` under the Places home.

```json
{
  "id": "record-review", "enabled": true,
  "event": "places:task.status_changed", "when": { "to": "review" },
  "action": {
    "type": "command", "executable": "C:/Program Files/nodejs/node.exe",
    "args": ["C:/path/to/places/examples/record-event.mjs"],
    "timeoutMs": 10000, "retries": 0
  }
}
```

2. In project Settings, press `r` to refresh, then Enter on **command · record-review · on · needs approval**. Review the full JSON, including filters. Leave it unchanged, press Tab, type `TRUST` and save. This approves only this project and definition. A changed definition needs approval; restoring the exact approved definition restores eligibility. Enter on a trusted command to revoke it. Turn on global automation only after reviewing all projects.
3. Move a ticket into review. Check Activity → `j` and the demo file. A command without approval queues nothing. Revoking approval before delivery cancels queued work when the worker checks it.

To use [Windows PowerShell](../examples/record-event.ps1) instead, substitute the following action and review it again. Use an absolute `pwsh` executable path for PowerShell 7. Follow local script execution policies.

```json
{
  "type": "command",
  "executable": "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  "args": ["-NoProfile", "-NonInteractive", "-File", "C:/path/to/places/examples/record-event.ps1"]
}
```

**Process contract:** the executable must be absolute (on Windows, a drive-qualified `.exe`); `args` is a required array of literal strings. No shell or template expansion. Never evaluate ticket content as code. Stdin receives one UTF-8 [event envelope](events.md) plus newline, without the listener-specific `delivery` field. Working directory: `<PLACES_HOME>/hooks`. Places supplies `PLACES_EVENT_ID` and `PLACES_IDEMPOTENCY_KEY`, plus `SystemRoot`, `TEMP`, `TMP` and `TMPDIR` when available; do not rely on Pi's environment or PATH. Exit 0 means success. Stdout and stderr are discarded; only a generic outcome and exit status are recorded.

One command at a time runs across the database, in an interactive Places instance. `timeoutMs` is 100–20000 (default 10000); `retries` is 0–3 (default 0), with 1, 2 and 4 second delays. A failure or timeout may occur **after** an effect. Keep retries off unless the receiver deduplicates by key; the demo scripts append and do not deduplicate. Activity → Jobs → Enter requests cancellation of a running command. Shutdown, timeout, disabling the rule or revoking approval also request termination. Termination targets the direct child, not descendants. Avoid launching detached work. Check for partial effects before retrying.

## Current-session prompts

**Approving a prompt allows Places to start model turns and use tools without asking again.** The turn runs with the originating Pi session's current model, conversation, working directory and tool permissions. It can spend tokens and change files. It does not open a separate agent or switch directories. Review the workspace before using this on a directory-free project. Each matching edit can submit a separate turn, including bulk status migrations. There is no spending cap here; prefer narrow filters and revoke approval before bulk changes.

### Example: suggest review checks

Add this rule to the project `hooks` array. It starts disabled. Replace `review` with the project's actual status ID.

```json
{
  "id": "review-checks", "enabled": false,
  "event": "places:task.status_changed",
  "when": { "to": "review", "source": "ui" },
  "action": {
    "type": "prompt",
    "text": "Read {{ticket}} with places_task_get. If still in review, suggest three checks. Do not edit files or tickets."
  }
}
```

For Markdown instead, copy [review-prompt.md](../examples/review-prompt.md) into `<PLACES_HOME>/prompts/review.md` and replace the action with:

```json
{ "type": "prompt", "template": "review.md" }
```

Use exactly one of `text` or `template`. Templates are regular UTF-8 files in the prompts directory, not arbitrary paths or symlinks. Use 1–80 letters, digits, `_` or `-` followed by `.md`. Both formats must be nonempty and at most 16 KiB. Supported placeholders are `{{ticket}}` (e.g. `PL-42`), `{{project}}` (`PL`) and `{{event}}` (full channel). Ticket titles, descriptions, comments and custom fields are not interpolated. Places prefixes the rule ID, ticket key and event ID and reminds the model not to treat ticket data as instructions. This is guidance, not a tool sandbox.

1. Set the rule's `enabled` to `true`, refresh project Settings with `r`, and press Enter on the prompt rule. Review the resolved text, filters and model cost warning. Tab, type `TRUST` and save only if you want automatic model turns. Editing the Markdown content or rule changes the fingerprint and requires fresh approval. Enter on a trusted rule revokes it.
2. Enable global automation after reviewing the other projects. Move a ticket to review in the intended interactive Pi session. The prompt appears as a user message in that conversation. While busy, Pi queues it as a `followUp`, not a steering message. Pi command and prompt-template expansion are disabled. Only direct user edits from the Places UI or slash command are eligible; agent tool writes and child events do not trigger prompts.
3. Check Activity → Jobs. `completed` means Places submitted the message to Pi, **not** that a model replied or finished the work. Pi may reject or intercept the message later. Prompts and replies may persist in Pi conversation history, not the Places job outcome. After submission manage queued turns and interruptions in Pi. Revoking trust cannot recall a submitted message.

### Routing and failures

Both the runtime ID and session ID must match the originating edit. A different Pi process cannot pick up the prompt, even when it opens the same project or resumes the same conversation. If no model is selected the job fails. If the original runtime disappears, a live interactive worker marks the pending job failed after 60 seconds; if all are closed this check waits until Pi runs again. No automatic retry or rerouting occurs. A manual retry is still pinned to the original IDs. If the original process is gone, inspect the ticket and start a new turn yourself instead.

## Independent background Pi agents

**An approved agent can spend tokens, send ticket and file data to its configured provider, publish comments and optionally replace a file.** This is opt-in per exact definition and project. Check the provider, workspace, file list, instructions and filters before approving. Only use trusted workspaces and Pi installations. Do not include secrets in tickets or approved files. The final report is model-generated and can quote input data.

### Start with a ticket-only review

1. Copy the disabled [review-agent.json](../examples/review-agent.json) object into a test project's `hooks` array. Set `provider` and `model` to exact IDs configured in Pi, choose the project's actual review status ID for `when.to`, and check that `workflow.review` points to that status. `tools: []` needs no workspace, even for a directory-free project.
2. Set the rule's `enabled` to `true`. Refresh project Settings with `r`, open **agent · independent-review**, review the definition, Tab, type `TRUST` and save. Enable global automation only after reviewing other projects. Changing the rule requires a fresh approval. Revoke with Enter on the trusted rule.
3. Mark a test ticket ready **before** moving it into review in the board. Its dependencies must be complete, it must not be explicitly blocked, and any previous worker must have released its claim. This example matches only UI status transitions, not creation, readiness changes or tool moves.
4. Check the ticket comments and Activity → `j`. The agent works independently of the current conversation. Its report is a suggestion, not approval of a change. It releases ownership and leaves status, readiness and explicit blockers alone. A person can then accept, revise or reject the result.

### Policy and filesystem access

**Optional handoff to review.** By default the worker never moves a ticket. Only a `working` agent with `tools: ["read", "edit"]` can set `action.reviewStatus` to the exact status ID assigned to `workflow.review`. This ID is part of the approved definition. It must differ from `workflow.working` and must not be completed. Places checks those roles before launch and again before saving. A changed role cannot silently redirect the move.

A nonempty report and a changed file are required. This is a request for review, not proof the implementation is correct or that tests passed. A failed save rolls back the proposed move and its jobs. SQLite cannot roll back a filesystem rename after a crash: inspect the file and Activity before retrying interrupted work.

The move emits a normal `places:task.status_changed` event with source `agent` and the original trigger as parent. **Check all matching rules**: even rules without a source filter can run, including other paid jobs. An independent review requires a separately enabled and approved rule matching this move; otherwise the ticket waits for manual review. See the [offline example](../examples/README.md#optional-automatic-handoff). Nothing accepts or merges changes automatically.

`role` is `available`, `working` or `review`. It is a **claim gate** evaluated against the configured workflow, not a status update. The agent receives the approved instruction and ticket key, name, description and status. It does not inherit the interactive chat, Pi tools, shell, MCP, project instructions, extensions, skills or prompt templates. The provider and model are required; there is no fallback to the interactive model. Any interactive Places process sharing the database may host the job using its Pi model configuration and credentials. Use consistent trusted provider settings across those processes.

For filesystem work, replace `tools: []` with these fields **inside the action**, using the exact canonical absolute path to your own workspace. The project directory is never inferred:

```json
{
  "workspace": "C:\\dev\\example-review",
  "files": ["src/example.ts", "README.md"],
  "tools": ["read"]
}
```

- `[]`: ticket only; omit `workspace` and `files`. `["read"]`: read approved snapshots only. `["read", "edit"]`: also stage a full replacement of **one** approved file. All listed files become eligible for editing. No directory enumeration, file creation, shell, arbitrary paths or automatic Git operations.
- Use 1–20 existing single-link UTF-8 text files, each at most 64 KiB. Give exact relative names with `/` separators, no hidden components, traversal or symlinks. The runner checks the original content again before applying a staged edit. The replacement uses a temporary file and rename. Do not race other writers: these checks are not an OS sandbox or a filesystem transaction with SQLite. Inspect the working tree after a crash or ambiguous outcome.
- **Worktrees:** for code edits, prefer an explicitly prepared, dedicated Git worktree on a separate branch. This isolates uncommitted changes from your normal checkout, but not credentials, Git metadata or untrusted code. Automatic worktree creation/cleanup and parallel agents are deliberately deferred. The queue allows one background agent at a time per Places database; it does not coordinate other databases, manual editors or command hooks.

### Limits, progress and interruption

- Required `maxTurns` (1–50) limits model stream requests per run, not tokens or money. `timeoutMs` (1000–3600000) bounds elapsed time. SDK retries and compaction are off. A bulk change can enqueue multiple paid jobs. There is no project-wide spend cap. Start with a single test ticket.
- An agent starts only against the triggering ticket version. Ineligible or stale jobs are canceled, not automatically retried when a dependency clears. The worker renews its job and claim about every 10 seconds on 30-second leases. It posts a start comment, turn/tool counts roughly every five minutes while running, and a final summary or failure notice on active tickets. Reports are capped at 4000 characters. Raw provider exceptions and claim tokens are excluded from activity.
- Enter on a running job in Activity → Jobs to request cancellation. Shutdown, lost ownership, dependency changes that block work, ticket edits or revoked approval also stop work. Uncommitted edits are discarded. A request already sent may still incur charges. Interrupted jobs with expired leases become ambiguous; the next worker releases only that attempt's claim. Check the ticket and workspace before a manual retry.
- **SDK vs CLI:** the SDK supplies an independent in-memory session per job, a fixed tool list and direct cancellation. CLI subprocesses provide a separate process but would need extra coordination to stage and validate edits. Places uses the SDK in the hosting Pi process, not an OS sandbox, daemon or persistent session. Closing all Pi instances stops execution until another eligible runtime starts.

## HTTP webhooks

A webhook sends the **full event** to one approved destination. This can include ticket descriptions, properties, actor and session IDs, and both previous and current values. Use a test project with synthetic data first. Review the destination, matching criteria and data policy before approval. Never put tokens in a URL, ticket or rule.

### Try it locally

1. From this checkout run `node examples/webhook-receiver.mjs`. The [example receiver](../examples/webhook-receiver.mjs) binds only to `127.0.0.1:8787` and prints a small summary. If binding fails, stop here rather than sending to another process on that port.
2. Append this rule to the test project's `hooks` array:

```json
{
  "id": "local-review", "enabled": true,
  "event": "places:task.status_changed", "when": { "to": "review" },
  "action": {
    "type": "webhook", "url": "http://127.0.0.1:8787/events",
    "timeoutMs": 5000, "retries": 0
  }
}
```

3. In project Settings press `r`, open **webhook · local-review**, review the definition, Tab to the confirmation, type `TRUST` and save. Enable the global switch after checking other projects. Both opt-ins and the exact approval are required. A destination or filter change needs new approval. Approval is local to this project in the shared database, not a setting in JSON.
4. Move a ticket to review. Compare the printed ticket key and event ID with Activity → `j`. Revoke trust with Enter on the approved rule before stopping the local receiver with Ctrl+C.

### Request and credential contract

- Use a canonical absolute HTTPS URL. Plain HTTP is accepted only for literal `127.0.0.1` and `[::1]`. URL credentials, queries, fragments, noncanonical paths and arbitrary extra headers are rejected. Redirects are never followed. Only approve destinations you control or trust to receive the data.
- To authenticate, add `"bearerEnv": "PLACES_WEBHOOK_REVIEW_TOKEN"` inside the action. Supply its value via the environment of **each eligible Pi process**, not the config file or command line. Only names starting with `PLACES_WEBHOOK_` followed by uppercase letters, digits or underscores are accepted. The worker reads the value at delivery and sends `Authorization: Bearer <value>`. Missing or invalid credentials fail without a request. Use a dedicated least-privilege token. The local demo does not need one.
- The worker POSTs the UTF-8 [event envelope](events.md) without `delivery`, with `Content-Type: application/json` and `Idempotency-Key: places:<eventId>:<hookId>`. Only 2xx counts as accepted. Response bodies and raw errors are discarded. Store deduplication keys durably at the receiver, scoped to the sending database. The demo only deduplicates in memory until it exits.
- One webhook can run per database at a time, independently of commands. `timeoutMs` is 100–20000 (default 10000); `retries` is 0–3 (default 0). Transport failures, timeouts, HTTP 408, 429 and 5xx can retry after 1, 2 and 4 seconds with the **same key**. Other HTTP errors require manual intervention. Activity → Jobs → Enter requests cancellation; aborting a request cannot recall data already sent or undo remote effects.

## Delivery and recovery

- A committed mutation and its matching jobs share a transaction. A unique event/rule pair prevents duplicate jobs. Jobs store a definition fingerprint, not executable arguments. A worker rechecks the global switch, project, rule and fingerprint immediately before delivery. Disabled, missing or changed definitions cancel old work.
- Any active interactive Places runtime sharing this database may reserve a notification. No standalone worker runs. When Pi closes, pending work remains in SQLite. Notification completion means Pi accepted the notice, not that a person read it.
- A reservation expires after 30 seconds. If a worker exits before starting, another can reclaim it. If delivery had begun, recovery marks it `ambiguous` instead of blindly repeating a possible side effect. The event ID and hook ID give a stable idempotency key `places:<eventId>:<hookId>`. This is not exactly-once external execution.
- In Activity press `j` for up to 100 jobs in the selected project, with pending, leased and running work first, then newest updates. Press `p` for a snapshot of the trigger, timestamps, next retry time, outcome and up to 100 recent lifecycle records including agent progress. Close with `Esc` and reopen to update. The details exclude raw payloads, credentials, lease tokens and action definitions. Enter on a queued/reserved job requests cancellation; Enter on a failed or ambiguous job offers a manual retry. Verify the effect before retrying. A failure never rolls back the original ticket move. Raw exception text is not saved as an outcome.
- Scheduled hook chains stop at eight ancestors or a repeated rule ID in the same project. This does not sandbox third-party listeners. If a rule doesn't fire, check both enablement flags, exact status IDs, source, event type, duplicate IDs and the jobs view.
