# Places

A local-first Pi package for projects and tickets. `/places` opens Projects, Board, Activity and Settings in one keyboard-driven interface. Board is currently a read-only list grouped by status. The interactive Kanban board, ticket forms, agent tools and automation are on the [roadmap](ROADMAP.md).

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

The third command lists up to 20 newest tickets, including `PL-1 [backlog] Write the quick start`. In the final step, select Places demo with Enter. Use `/places list` to list projects without opening the UI. Project keys start with a letter and contain letters and digits. Names can contain spaces; don't add quotes. New tickets start unready. `/skill:places` provides command guidance, not agent-side ticket editing.

To install persistently, use `pi install C:\Users\jonah\dev\places` in a shell without the sandbox override, then start Pi or run `/reload`. Pi loads this checkout directly. After editing the package use `/reload` or restart Pi. `pi remove C:\Users\jonah\dev\places` unregisters the package without deleting the data.

## Using the interface

`/places board`, `/places projects`, `/places activity` and `/places settings` open a specific page. Without an explicit page, `/places` opens Board if a project is active, otherwise Projects. The Pi footer shows the current project.

| Where | Keys |
|---|---|
| Pages | Tab/Shift+Tab or ←/→ switch pages; ↑/↓ browse; Enter opens; `r` reloads; `h` shows help; Esc backs out |
| Projects | `n` new, `e` edit, `a` archive, `f` search, Enter selects, `u` returns to directory matching |
| Settings | `g` toggles project/global defaults, Enter edits, `j`/`k` move a status, `d` removes a field or status |
| Forms | Tab or Enter advances, Shift+Tab goes back, Ctrl+S saves, Esc cancels. Confirm discarding changes with `y`. |

An explicit project selection belongs to this Pi session branch. Otherwise the closest directory ancestor wins. A project without a directory can always be selected manually. See [configuration](docs/configuration.md) for status migration, workflow and field examples.

## Storage

The first `/places` command initializes `~/.places` (or `PLACES_HOME`). The extension opens `places.db` for each command and closes it before returning. Use a **local** filesystem supporting hard links, such as NTFS. Do not share a WAL database via a network drive or file sync. Multiple local processes can read concurrently; writes serialize. Each connection enables foreign keys, WAL, a 5-second busy timeout and `synchronous=NORMAL`. A power loss can lose recently committed changes. If a lock timeout occurs, retry after the other writer finishes. Close all users before copying the whole data directory for backup; do not copy only a live database file.

`config.json` holds defaults. New projects snapshot those defaults in `projects/<id>/config.json`; changing global defaults does not rewrite existing projects. A project file's `initialStatus` must match one of its unique `statuses[].id` values. The original snapshot in SQLite allows a missing project file to be recreated on ticket creation. Back up edited configs too.

## Ticket services (TypeScript, not yet exposed as commands)

- `src/tickets.ts`: `getTask`, `updateTask`, `addComment`, `listComments` and `taskHistory` take internal ticket IDs. Pass the version you read to `updateTask`; on `VersionConflict`, inspect `error.current` and reconcile rather than blindly retrying. Comments do not invalidate open editors. `properties` replaces the whole object.
- Set `status` to move and `beforeId` to insert before a destination ticket (`null` appends). Omit `beforeId` for completed columns. Reordering within a column never emits a status-change event.
- Set `blockedReason` to a nonempty reason to block, comment and release a claim atomically. Set it to `null` to unblock. `src/dependencies.ts` tracks same-project prerequisites independently: `dependencies(...).effectivelyBlocked` includes both sources. Only a completed status satisfies a prerequisite.
- `src/claims.ts`: `claimNext` reserves one ready, eligible ticket in `workflow.available` order, then board order. It does not move it. Pass the returned token and same actor/session to `changeClaim` for heartbeat or release. Claims default to 15 minutes; renew before expiry. Expired claims stop counting immediately and their expiration events are recorded on the next claim attempt for the project. Claims coordinate workers, not access control over manual edits.
- Schema 3 migrates on open. History is stored in the same transaction as each change; live hook delivery is not implemented yet.

## Develop

- `npm ci` installs development dependencies.
- `npm run check` runs TypeScript checking and SQLite tests, including a four-process write test. Run either part with `npm run typecheck` or `npm test`.
- `npm run test:e2e` runs real interactive Pi in isolated Rex sessions. See [testing](docs/testing.md).
