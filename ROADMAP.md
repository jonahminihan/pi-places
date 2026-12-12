# Places roadmap

Places is a local-first Pi package for managing projects and tickets. It must work as a manual board, as a user-directed agent workspace, and as an opt-in autonomous pipeline. Moving a card, editing a status, and asking Pi to move a ticket all use the same service, validation, history and automation rules.

This is the working checklist. Check an item only after verifying it. Keep unfinished parts unchecked and record changed decisions here. Code lives in `C:\Users\jonah\dev\places`; user data lives in `~/.places/`, outside the repository.

## 0. Repository and scope

- [x] Initialize the Git repository on `main`.
- [x] Record the agreed scope and acceptance checks.
- [x] Prove real Pi terminal testing via Rex: isolated session, keyboard input, live screen checks, resize and cleanup. See [testing guide](docs/testing.md) and `npm run test:e2e`.
- [x] Honor `PLACES_HOME` for isolated test data and exercise the actual `/places` extension through the Rex harness.
- [x] Scaffold a TypeScript Pi package with extension and skills, test and typecheck scripts, and local install/reload instructions. Verify the actual Pi runtime supports `node:sqlite`.

## 1. Shared core and SQLite

- [x] Initialize `~/.places/places.db`, `config.json`, `projects/<id>/config.json`, `hooks/`, `prompts/`, `logs/` and `backups/` as needed. Never overwrite existing user config on startup.
- [x] Use WAL, `busy_timeout=5000`, `synchronous=NORMAL`, `foreign_keys=ON`, prepared statements and short transactions. Serialize migrations, handle busy errors and close resources on reload/shutdown. Document local filesystem and durability requirements.
- [x] Projects: internal ID, unique name, unique stable key, description, optional directory, JSON properties, timestamps and archive state. Allocate per-project ticket numbers atomically; display `PL-42` while retaining global internal IDs. Never reuse numbers.
- [x] Tasks: ID, `projectid`, project-local number, name, Markdown description, `ready` (false by default), status ID, position, JSON object `properties`, version, timestamps and archive state. Track when a ticket entered its status separately from general edits. Index board and completion queries.
- [x] Add explicit blocks independent of readiness and status, recording reasons, progress comments and durable block/unblock events. Skip explicitly or dependency-blocked tickets during claims. Verify the sources clear independently.
- [x] Wire blocking/unblocking into the editor. Highlight blocked cards with a text badge and color, show reasons and unresolved dependencies in details, and support filtering.
- [x] Wire blocking/unblocking into agent tools and `places-work` (phase 4).
- [x] Add persistent, attributed, timestamped Markdown comments for people and agents. Support listing and posting without replacing the ticket description.
- [x] Add directed dependencies and reverse “blocks” links. Reject self-links, duplicates and cycles. Show unresolved blockers separately from readiness. Start with same-project links; do not silently resolve a dependency by archiving it.
- [x] Implement ticket, comment and dependency services. Use optimistic versions for edits, gapped positions and transactional column rebalancing for moves. Return the current ticket on a version conflict.
- [x] Extend project services with editing/archive and reject stale edits with cancel/reload instructions. Ticket editor conflict recovery remains in phase 3.
- [x] Persist project and ticket creation events atomically with their records; expose creation and listing through `/places` commands (see [README](README.md)).
- [x] Persist ticket, comment, dependency and claim mutations with event ID, schema version, time, project/ticket IDs, actor, source, session, before/after changes and parent event. Live post-commit dispatch belongs to phase 5.
- [x] Add atomic claims with ownership, heartbeat, expiration and release. A ticket is ready when sufficiently specified for work; status, blockers and existing claims are separate eligibility checks. Claiming the next eligible ticket must be safe across processes.
- [x] Test simultaneous initialization, writes and numbering across processes, transaction rollback and migration recovery in temporary data directories.
- [x] Test concurrent claims, dependency cycles and stale edits.

## 2. One Places UI, including configuration

- [x] Register `/places` to open one persistent keyboard-driven Pi TUI. Board, Projects, Settings and Activity are pages inside the same shell, not separate command sessions. Direct commands should deep-link into that shell. Open Projects if nothing is selected.
- [x] Provide visible page navigation, keyboard help, per-page cursor positions, project search and dirty form guards. Verify navigation, narrow resize, light theme and dialog dismissal in Rex. Drag cancellation and column scroll state belong to phase 3.
- [x] Projects page: search, select, create, edit, archive, show counts and set or clear an optional directory. Directory-free projects are first-class. Resolve explicit session selection before the closest matching directory ancestor; handle Windows path boundaries and casing.
- [x] Show the current project name via Pi's footer status API. Verify selection, rename, archive and reopening the shell.
- [x] Verify branch-based selection and footer restoration across a persisted Pi session resume, reload and session switch with two running instances.
- [x] Support global defaults and project overrides through both JSON and Settings. Copy the default ordered statuses into new projects: `backlog → todo → inprogress → review → done`. Initial status is `backlog`. Stable IDs are distinct from editable labels and colors.
- [x] Settings page: edit project details, directory, status order/labels/colors, initial status, workflow roles, custom field definitions, board ID/readiness preferences and global automation flag. Support global defaults separately from existing projects. Hook execution and trust controls remain in phase 5.
- [x] Add safe two-step status migration (move, then remove the empty status; see [configuration](docs/configuration.md)): preview affected ticket counts, require a destination before removing an occupied status, and keep unknown statuses visible after manual edits. Validate references in workflows/hooks. Make config writes atomic, detect concurrent changes, recover interrupted migrations and report invalid JSON with actionable locations.
- [x] Define typed project/task fields backed by JSON, with defaults, validation, project inputs, card visibility metadata and preservation of extra properties.
- [x] Add multiline and single-choice controls to the generated forms, and use field definitions in the ticket editor and on cards. Multiselect values use JSON arrays.
- [x] Verify switching Board → Projects → Settings → Board without closing Places, including a directory-free project. Confirm JSON edits and UI edits round-trip to the same effective configuration.

## 3. Board and ticket workflows

- [x] Render columns in config order with total counts, readiness, blockers, ticket keys, claim state and configured card fields. Support horizontal scrolling and independent vertical scrolling, search and filters.
- [x] Show only the latest **20** tickets per completed column, using the completed workflow role rather than a literal label. Order by most recent entry into that status, then stable ID. Comments and edits do not reset completion time; reopening and completing again does. Query the limit in SQLite, not after loading all completed tickets.
- [x] Show “20 of N” and “v View all” and a searchable, paginated completed-ticket dialog with details, editing and reopening. Keep older tickets in the database and accessible to tools. Use recency rather than manual order in completed columns; allow moves into and out of them.
- [x] Navigate with arrows or Vim keys. Space picks up a focused card, expands its preview and shows a drop marker. Move between columns or reorder within one; Space/Enter commits and Esc cancels. No writes or hooks while previewing. Reordering is not a status change.
- [x] Build shared create/edit forms for all writable fields, defaulting new tickets to the focused column. Include multiline Markdown editing, custom fields, raw extra JSON, readiness, dependencies, validation and unsaved-change protection.
- [x] Detail view: rendered Markdown, comments and progress updates, blockers/dependents, history and recorded claim activity. Hook/agent execution will populate automation activity in phase 5. Allow commenting, linking/unlinking dependencies, editing, archiving and restoring.
- [x] Refresh across processes without losing selection, dragging state or drafts. Revalidate before dropping a ticket modified elsewhere.
- [x] Test 0/20/21+ completed tickets, equal timestamps, renames, reopen/recomplete, paging, canceled moves, same-column reorders and concurrent agent updates.

## 4. Pi tools and skills

- [x] Expose [11 structured tools](docs/agents.md) for project discovery/selection/config inspection, ticket search/get/create/update/move/archive/restore/history, comments, dependencies and claims. Resolve project-scoped keys unambiguously. Paginate results. Never instruct skills to write SQL.
- [x] `places`: general natural-language project and ticket management without the UI.
- [x] `places-plan`: deduplicate, break requirements into tickets, add acceptance criteria and dependency links, and assess readiness.
- [x] `places-triage`: identify ambiguity, blockers and duplicates; ask for clarification before marking underspecified work ready.
- [x] `places-work`: discover workflow roles, claim eligible work, respect dependencies, implement, verify, update the ticket and release the claim. Post meaningful progress comments about **every five minutes** during long tasks, at the next available checkpoint after a blocking operation, and immediately on blockers. Avoid repetitive filler. Always finish with a summary of changes, verification, outstanding issues and next status, including on failure when possible. Skill guidance is not a guaranteed timer.
- [x] `places-review`: independently check requirements, changes and tests, comment with findings and route for rework or completion according to project roles.
- [x] Verify UI and tool status changes produce the same business event. Test competing claimants, custom workflow roles, guarded writes and independent review handoff. Verify real Pi discovery of all tools and skills in Rex.
- [x] Live `places-work` trial with ChatGPT GPT-6 Luna: observed tool/event parity, milestone and closing comments, review handoff and release with an explicit project and claim role. The first, less specific attempt stopped before claiming. The successful task was shorter than five minutes; long-running progress cadence remains unmeasured.

## 5. Events and automation

- [x] Publish versioned `pi.events` notifications for project lifecycle/config, task lifecycle, status, readiness, reorder, comments, dependencies, claims and hook outcomes. Keep session selection local. Document stable event names, including `places:task.status_changed`.
- [x] Bridge committed events across active Pi processes using persisted IDs and per-runtime cursors; deduplicate local echoes. Separate notification fan-out from job execution. Do not replay old side effects on startup.
- [x] Creation emits `places:task.created`, not a synthetic status change. Hooks can explicitly subscribe to creation. Same-status edits, reorders, canceled moves and rolled-back transactions must not trigger status jobs.
- [x] Define validated named rules with enablement, event, from/to, readiness, actor/source and property filters, action settings, timeouts and retry policy. Add Settings controls, rule previews and dry runs.
- [x] Persist matching jobs with unique event/hook identity, leases, attempts, originating runtime, outcomes and redacted logs. Atomically claim work across running Pi instances, recover expired leases, handle ambiguous outcomes and support idempotency keys. No standalone worker: pending work waits when no eligible Pi runtime is running.
- [x] Ship automation off by default. Require explicit trust for executable or outbound actions and changed definitions. Keep secrets out of configs/logs, treat tickets as untrusted data, constrain concurrency, prevent recursive chains and provide stop/cancel controls. Hook failures never undo a ticket move.
- [x] **Notification hooks:** opt-in JSON and Settings rules, committed event matching, job history, pending cancellation and confirmed manual retry. Verified three concurrent Rex sessions see one event each and execute one notification.
- [x] **Extension events:** document and test `pi.events.on` listeners with typed payloads, local versus remote delivery and cleanup.
- [x] **Command hooks:** executable plus argument array, JSON stdin and documented environment variables. No shell interpolation of ticket data. Include PowerShell and cross-platform examples.
- [x] **Current-session prompts:** inline prompts or Markdown templates, routed only to the intended session. Queue follow-ups while busy; surface unavailable targets instead of hijacking another session.
- [x] Live prompt submission and busy follow-up returned both ticket keys in order in one Pi SDK session. Rex separately verifies Settings approval/revocation without model calls.
- [x] **Background Pi agents:** publish agent outcomes, compare SDK and CLI isolation, then implement independent sessions, explicit project workspace, model/tool policy, bounded concurrency, cancellation, progress comments, claim recovery and final results. Require a workspace choice for filesystem work on directory-free projects. Evaluate Git worktrees for parallel edits.
- [x] **HTTP webhooks:** opt-in destinations, JSON events, secret references, timeouts, bounded retries and idempotency headers. Include a local receiver example.
- [x] Live GPT-6 Luna worker saved the approved test file, posted a report, moved to review and released its claim. [Live trials](docs/testing.md#live-subscription-trials) are separate from offline tests. The first version serializes agents and stages one approved file per job; evaluate automatic worktrees before enabling parallel agents.
- [x] Activity page: show event history, queued/running/failed jobs, agent progress, redacted output, cancel and manual retry. Surface pending jobs after restart.
- [x] Test three Pi sessions receiving one event but only one claiming each job, failure after an external side effect, restart, offline sessions, loops, timeouts, cancellation and untrusted configs.

## 6. Documentation and release checks

Documentation ships with each feature, not just at the end.

- [x] `README.md`: installation, quick start for manual users, page navigation, keyboard shortcuts, skills, data location, upgrades, consistent SQLite backup/restore and uninstall.
- [x] `docs/configuration.md`: annotated global/project examples, precedence, optional directories, stable keys, workflow roles, status migrations, field types, validation and troubleshooting.
- [x] `docs/automation.md`: step-by-step opt-in, rule reference, filter matching, templates, trust, dry runs, job routing, retries, cost limits, logging, cancellation, recovery and disabling automation. Explain what happens when Pi closes and why external actions are not exactly-once.
- [x] `docs/events.md`: event catalog, payload examples, ordering/scope, extension listener tutorial and deduplication guidance.
- [x] `examples/`: safe-by-default recipes for each option, human-directed implementation/review instructions and a runnable offline pipeline with dependency gates, staged edits, failure recovery, independent review and human handoffs.
- [x] Optional implementation → review handoff via an approved working agent's `reviewStatus`. Verified manual and automatic paths with scripted agents, including workflow drift and write conflicts. Independent review is separately approved; no automatic acceptance or merge.
- [x] Validate examples against the actual schemas. Run the manual workflow with automation disabled, then exercise all five integration paths in a temporary project. Smoke-test in Rex and two simultaneous Pi sessions. Offline release checks use a recording prompt sender, scripted agent and loopback HTTP; live trials remain separate.

## Deferred

Mouse support and a standalone worker are out of scope for this release. Keep the core independent of Pi UI so a later CLI or worker can reuse the same mutation and event paths.
