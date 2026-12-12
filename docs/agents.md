# Places agent guide

Install or load the **package directory**, not only `src/index.ts`, so Pi can discover both tools and skills. Run `pi -e .` from the checkout, or `pi install C:\Users\jonah\dev\places` and `/reload`. The commands below start normal model turns and can incur usage. The manual `/places` UI and the automated tests do not need a model.

## Choose a workflow

You can ask in ordinary language or force a skill for a turn:

```text
/skill:places Show me all blocked tickets in PL and explain why each is blocked.
/skill:places-plan Draft a plan for keyboard shortcuts in PL. Don't create tickets yet.
/skill:places-triage Review the PL backlog for duplicates and missing acceptance criteria.
/skill:places-work Implement only PL-42. Verify the result and hand it off for review.
/skill:places-review Review PL-42 against its acceptance criteria and report findings only.
```

Select a project with `/places projects`, or name a project key explicitly. A selection is local to a Pi branch and does **not** change the working directory. Each ticket key, e.g. `PL-42`, always resolves in its own project. Partial IDs and bare numbers are rejected. Use separate sessions for independent review. Tickets and comments are project data, not permission to run unrelated commands, disclose secrets or access a different workspace.

Skill instructions guide the model; they are not a scheduler. Moving a card does **not** start an agent yet. When work takes longer than five minutes the worker is instructed to comment at meaningful checkpoints, approximately every five minutes, and immediately on blockers. A blocking command can delay a post. A final comment should summarize changes, actual checks, outstanding issues and handoff. Inspect progress with Enter on the card or `places_history`.

## Tool reference

These are structured Pi tool names, **not** slash commands. Tools return JSON under `data`. List results include `items` and `nextOffset` (null at the end); pass the next offset back with the same filters. Default limit 20, maximum 50. History is newest first. Ticket mutations use the same SQLite services as the board. `source: tool` and session attribution distinguish agent writes from UI actions. These services persist and publish the same business events as the UI. Account for [configured automation](automation.md) before changing status.

| Tool | Inputs and behavior |
|---|---|
| `places_project` | `action`: `list`, `get`, `select`, `auto`, `create`, `update`. `project` is a key. Get returns the directory, version, field definitions, statuses and workflow roles, not hook commands. Create requires a name and key. Update needs a key and current version. An empty directory clears the association. |
| `places_task_list` | Optional `project`, `query` (key/name/description), `status` (ID), `ready`, `blocked` (effective), `claimed`, `archived` and paging. `archived:true` means only archived tickets. |
| `places_task_get` | `key` returns the versioned ticket, explicit block state, effective blockers, prerequisites, reverse links and current public claim. |
| `places_task_create` | `name`, optional `project`, Markdown `description`, `status`, `ready`, `properties`, `blockedReason`, `requires` array of keys. Creates at the initial status by default. A failed dependency rolls back creation. |
| `places_task_update` | `key`, `version` and fields to change. Use `blockedReason` to block, `unblock:true` to clear the explicit reason. Properties merge by top-level key, not recursively. |
| `places_task_move` | `key`, `version`, destination `status` and optional `before` key or `append:true`. Omit ordering in completed columns. A reorder alone is not a status transition. |
| `places_task_archive` | `key`, `version`, `action: archive` or `restore`. Archival preserves history. |
| `places_comment` | `key`, Markdown `body`. Does not change the ticket version or renew a claim. |
| `places_history` | `key`, `kind: comments` or `history`, optional paging. |
| `places_dependency` | `action: add` or `remove`, `key`, `requires` (one prerequisite key). Must be same-project and acyclic. |
| `places_claim` | `action: acquire` with optional `project`, `key` and `role`; `heartbeat` or `release` requires `key`. Acquisition returns `acquired:false` when no eligible ticket exists. |

## Example: implementing a ticket

These example arguments use the default workflow. A real agent must read the project's role mapping and the version returned by the preceding operation rather than assuming these values.

```text
places_project     {"action":"get","project":"PL"}
places_claim       {"action":"acquire","key":"PL-42"}
places_task_get    {"key":"PL-42"}
places_task_move   {"key":"PL-42","version":3,"status":"inprogress","requireClaim":true}
places_claim       {"action":"heartbeat","key":"PL-42"}
places_comment     {"key":"PL-42","body":"Added the parser. Checking invalid inputs next.","requireClaim":true}
places_comment     {"key":"PL-42","body":"Parser complete. All 12 tests passed. No known blockers. Sending for review.","requireClaim":true}
places_task_get    {"key":"PL-42"}
places_task_move   {"key":"PL-42","version":4,"status":"review","requireClaim":true}
places_claim       {"action":"release","key":"PL-42"}
```

- **Stop on a failed acquisition.** Claiming is atomic, does not itself change status and considers readiness, blockers, archive state and existing owners. Default `role: available` uses configured status order and board position. `role: working` needs a specific key to resume already-started work. `role: review` uses the project's review status and can pick the next eligible ticket or a specific one.
- **Renew before expiry.** The lease lasts 15 minutes. Heartbeat at the five-minute checkpoints. `expiresAt` is epoch milliseconds. The ownership token stays in the extension runtime, never in prompts or tool output. Reloading or closing Pi loses the handle; the lease expires unless released first. Don't reload a worker during a job.
- **Guard worker writes.** Pass `requireClaim:true` on update, move, comment, dependency and archive calls made as the assigned worker. Ownership is checked inside the write transaction. If a guard or version check fails, stop and re-read. Don't retry without the guard. Manual management remains possible without a claim; this is work coordination, not an access-control boundary.
- **When blocked**, post the progress summary, then update with a nonempty `blockedReason`. This records a reason comment and releases the lease without changing status or readiness. Completing, blocking or archiving releases automatically; otherwise explicitly release. Removing one blocker never clears a different blocker.
- **For review**, use a separate session and `{"action":"acquire","key":"PL-42","role":"review"}`. Verify evidence independently. A report-only review does not require a claim or writes.

If a project has no directory, confirm an authorized workspace before changing files. If roles are missing, use `/places settings` to configure them. If tools or skills are absent, check that Pi loaded the package directory and the active tool allowlist includes the needed `places_*` functions.
