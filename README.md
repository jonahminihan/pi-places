# Places

Try `node examples/pipeline.ts` for a [disposable offline rehearsal](examples/README.md) of dependency checks, failed edits, retry and independent review. Add `--auto-review` to rehearse the optional automatic handoff. Both versions leave acceptance to you and need no model or credentials.

A local-first Pi package for projects and tickets. `/places` opens Projects, Board, Activity and Settings in one keyboard-driven interface. Board is an interactive Kanban view. Manage tickets in conversation using 11 Pi tools and five skills. Subscribe to [live events](docs/events.md) or set up [opt-in automation](docs/automation.md): notifications, local commands, webhooks, current-session prompts and [independent background Pi agents](docs/automation.md#independent-background-pi-agents).

## Try it without installing

Use Node 26 and Pi 1.10.0. In a new PowerShell window:

```powershell
cd C:\Users\jonah\dev\places
$env:PLACES_HOME = Join-Path $PWD '.sandbox'
pi -e .
```

In Pi, enter one command at a time:

```text
/places project new PL Places demo
/places task new PL Write the quick start
/places tasks PL
/places
```

The third command lists up to 20 newest tickets, including `PL-1 [backlog] Write the quick start`. In the final step, select Places demo with Enter. Use `/places list` to list projects without opening the UI. Project keys start with a letter and contain letters and digits. Names can contain spaces; don't add quotes. New tickets start unready.

To install persistently, use `pi install C:\Users\jonah\dev\places` in a shell without the sandbox override, then start Pi or run `/reload`. Pi loads this checkout directly. After editing the package use `/reload` or restart Pi. `pi remove C:\Users\jonah\dev\places` unregisters the package without deleting the data.

## Working with Pi agents

Load the package directory so Pi can discover [the five skills and structured tools](docs/agents.md). For example:

```text
/skill:places Show blocked PL tickets and their prerequisites.
/skill:places-plan Draft a plan for search without creating tickets yet.
/skill:places-triage Identify unclear requirements in PL.
/skill:places-work Claim and implement the next ready PL ticket.
/skill:places-review Review PL-42 and report findings only.
```

Skills start model turns and can make real changes. `places-work` asks for progress comments at roughly five-minute checkpoints and a closing summary. This is not a timer. Moving a card launches a worker only if an approved, enabled [agent rule](docs/automation.md#independent-background-pi-agents) matches and the claim succeeds.

## Using the interface

`/places board`, `/places projects`, `/places activity` and `/places settings` open a specific page. Without an explicit page, `/places` opens Board if a project is active, otherwise Projects. The Pi footer shows the current project.

| Where | Keys |
|---|---|
| Pages | Tab/Shift+Tab switch pages; ↑/↓ browse; Enter opens; `r` reloads; `?` shows help; Esc backs out |
| Board | Arrows or `hjkl` navigate, Space picks up/drops, Enter opens, `n` creates, `e` edits, `c` comments, `t` toggles ready |
| History | `v` on a completed column shows all completions; `x` opens archived tickets; `a` archives or restores; ←/→ page through results |
| Search | `f` opens search and filters. Use Tab then ←/→ to choose all, ready, blocked or claimed. Ctrl+S applies. Esc clears a board filter. |
| Projects | `n` new, `e` edit, `a` archive, `f` search, Enter selects, `u` returns to directory matching |
| Settings | `g` toggles project/global defaults, Enter edits, `j`/`k` move a status, `d` removes a field, status or rule |
| Rules | `n` new, `e` edit, `t` toggle, `p` preview, Ctrl+P dry-run a draft, Enter review/revoke approval |
| Activity | `j` switches events/jobs, `p` shows job details, Enter offers cancel/retry when applicable |
| Forms | Tab/Shift+Tab changes fields, ←/→ cycles choices, Enter inserts a newline in Markdown, Ctrl+S saves, Esc cancels. Confirm discarding changes with `y`. |

An explicit project selection belongs to this Pi session branch. It follows branch navigation, `/reload` and resuming a saved session; another Pi session can select a different project. Pi only writes a new session file after a user or assistant message exists, so a session containing only slash commands may not survive exit. Without an explicit selection the closest directory ancestor wins. A project without a directory can always be selected manually. See [configuration](docs/configuration.md) for status migration, workflow and field examples.

### Moving and editing tickets

Pick up a card with Space, choose a column with ←/→ and a drop position with ↑/↓. Space or Enter commits. Esc cancels without changes. Clear filters before picking up cards so hidden neighbors cannot change the intended order. Completed columns always sort by when a ticket entered that status and show the latest 20, even if an older ticket gets comments. Use `v` then `f` to search the full history. Edit the status to reopen a ticket.

The editor accepts a Markdown description, an explicit blocked reason (clear to unblock), comma-separated same-project prerequisites such as `PL-1, PL-3`, custom fields and an extra JSON object. Ctrl+S saves these together. Enter on a card opens the description, dependencies, comments, claim and history. `●` means ready; `○` means not ready. A ticket can be both ready and blocked.

The open board polls for commits from other processes. During a drag or edit, it keeps the preview/draft intact and checks for conflicts on save. If prompted to discard and reload, `n` returns to the draft so you can copy your changes first. Use `r` to reload configuration after editing a JSON file.

## Storage

The first `/places` command initializes `~/.places` (or `PLACES_HOME`). Commands use short-lived connections. A session-scoped event bridge keeps a separate connection once the database exists and closes it on shutdown. Use a **local** filesystem supporting hard links, such as NTFS. Do not share a WAL database via a network drive or file sync. Multiple local processes can read concurrently; writes serialize. Each connection enables foreign keys, WAL, a 5-second busy timeout and `synchronous=NORMAL`. A power loss can lose recently committed changes. If a lock timeout occurs, retry after the other writer finishes. Close all users before copying the whole data directory for backup; do not copy only a live database file.

`config.json` holds defaults. New projects snapshot those defaults in `projects/<id>/config.json`; changing global defaults does not rewrite existing projects. A project file's `initialStatus` must match one of its unique `statuses[].id` values. The original snapshot in SQLite allows a missing project file to be recreated on ticket creation. Back up edited configs too.

## Backup, restore and upgrades

Use Node 26 from the package checkout. **Check `PLACES_HOME` first**: `create` reads that home, or `~/.places` if unset. Finish active work, stop other writers and avoid editing config or scripts during the snapshot. The command uses SQLite's backup API, including committed WAL data. It checks database integrity and rejects detected concurrent changes. A single SQLite snapshot cannot make separate filesystem writes transactional.

```powershell
# In the shell configured for the source home:
$backup = node src/backup.ts create
if ($LASTEXITCODE -ne 0) { throw 'Backup failed' }
$backup  # new directory under <PLACES_HOME>/backups/
```

Keep the **entire snapshot directory** together. Copy it to separate protected storage, including `manifest.json`, `snapshot.sqlite`, `config.json`, `projects/`, `hooks/` and `prompts/`. Preserve empty directories. Other backups, logs, Pi sessions, external scripts and project workspaces are not included. Symbolic links and special files in the copied trees are rejected. Backups are not encrypted: they can contain ticket data, credentials in user files, approval records and lease tokens. SHA-256 checksums detect damage, **not malicious changes**. Only restore trusted snapshots. Never point Pi directly at a backup.

### Restore into a fresh directory

Use a new path under an existing local parent. The restore command refuses an existing destination, checks checksums and SQLite integrity, then migrates the copy if necessary. Do not start Pi against that path until restore finishes.

```powershell
# If using another shell, set $backup to the saved snapshot directory first.
$newHome = Join-Path $HOME 'places-restored'
node src/backup.ts restore $backup $newHome
if ($LASTEXITCODE -ne 0) { throw 'Restore failed' }
$env:PLACES_HOME = $newHome
pi -e .  # use plain pi if installed persistently
```

Check `/places list`, a few tickets and Activity. Restoring turns global automation **off**, removes approvals, releases claims, cancels pending/reserved jobs and marks interrupted running jobs ambiguous. Check external effects before retrying anything. Rules remain in project files; review them and any absolute workspace paths before enabling automation. A restored copy can reuse event IDs and idempotency keys. Do not run the original and restored home as parallel production workers.

Keep using the new `PLACES_HOME` in each shell, or close every Pi using either directory, rename the original home aside, and move the **entire** restored directory into its place. Retain the original until verified. Never merge individual database, WAL or SHM files.

### Upgrade or roll back

1. Close all Places sessions, create a backup with the current checkout and note `git rev-parse HEAD`. Keep a copy outside the home.
2. Update the checkout to the intended revision (`git pull --ff-only` for a clean tracking branch), run `npm ci` and restart Pi. The first connection automatically migrates the shared database. Do not mix old and new extension versions across processes.
3. If rollback is necessary, close every instance and return to the previous checkout and dependencies. Restore the **pre-upgrade** snapshot into a fresh directory with that version. Older code refuses newer database schemas; do not manually lower `user_version`.

To uninstall a persistent package, run `pi remove C:\Users\jonah\dev\places` and restart Pi. If using `-e .`, simply omit the flag. Neither action deletes Places data or backups.

## Ticket services (TypeScript)

- `src/tickets.ts`: `getTask`, `updateTask`, `addComment`, `listComments` and `taskHistory` take internal ticket IDs. Pass the version you read to `updateTask`; on `VersionConflict`, inspect `error.current` and reconcile rather than blindly retrying. Comments do not invalidate open editors. `properties` replaces the whole object.
- Set `status` to move and `beforeId` to insert before a destination ticket (`null` appends). Omit `beforeId` for completed columns. Reordering within a column never emits a status-change event.
- Set `blockedReason` to a nonempty reason to block, comment and release a claim atomically. Set it to `null` to unblock. `src/dependencies.ts` tracks same-project prerequisites independently: `dependencies(...).effectivelyBlocked` includes both sources. Only a completed status satisfies a prerequisite.
- `src/claims.ts`: `claimNext` reserves one ready, eligible ticket in `workflow.available` order, then board order. It does not move it. Pass the returned token and same actor/session to `changeClaim` for heartbeat or release. Claims default to 15 minutes; renew before expiry. Expired claims stop counting immediately and their expiration events are recorded on the next claim attempt for the project. Claims coordinate workers, not access control over manual edits.
- Schema 5 migrates on open. Mutations and matching jobs are recorded transactionally. In Activity press `j` to switch between event history and hook jobs, then `p` for job details. In project Settings use `n`/`e` to create or edit a rule and `Ctrl+P` to [dry-run an unsaved draft](docs/automation.md#edit-and-test-a-rule-without-running-it).

## Develop

- `npm ci` installs development dependencies.
- `npm run check` runs TypeScript checking and SQLite tests, including a four-process write test. Run either part with `npm run typecheck` or `npm test`.
- `npm run test:e2e` runs real interactive Pi in isolated Rex sessions. See [testing](docs/testing.md).
