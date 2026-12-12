# Places

A local-first Pi package for projects and tickets. The first working version supports creation and listing via slash commands. The board, settings pages, editing, agent tools and automation are still on the [roadmap](ROADMAP.md).

## Try it without installing

Use Node 26 and Pi 1.10.0. In a new PowerShell window:

```powershell
cd C:\Users\jonah\dev\places
$env:PLACES_HOME = Join-Path $PWD '.sandbox'
pi -e .
```

In Pi, enter one command at a time:

```text
/places
/places project new PL Places demo
/places task new PL Write the quick start
/places tasks PL
```

The last command lists up to 20 newest tickets, including `PL-1 [backlog] Write the quick start`. Project keys start with a letter and contain letters and digits. Names can contain spaces; don't add quotes. New tickets start unready. `/skill:places` provides command guidance, not agent-side ticket editing.

To install persistently, use `pi install C:\Users\jonah\dev\places` in a shell without the sandbox override, then start Pi or run `/reload`. Pi loads this checkout directly. After editing the package use `/reload` or restart Pi. `pi remove C:\Users\jonah\dev\places` unregisters the package without deleting the data.

## Storage

The first `/places` command initializes `~/.places` (or `PLACES_HOME`). The extension opens `places.db` for each command and closes it before returning. Use a **local** filesystem supporting hard links, such as NTFS. Do not share a WAL database via a network drive or file sync. Multiple local processes can read concurrently; writes serialize. Each connection enables foreign keys, WAL, a 5-second busy timeout and `synchronous=NORMAL`. A power loss can lose recently committed changes. If a lock timeout occurs, retry after the other writer finishes. Close all users before copying the whole data directory for backup; do not copy only a live database file.

`config.json` holds defaults. New projects snapshot those defaults in `projects/<id>/config.json`; changing global defaults does not rewrite existing projects. A project file's `initialStatus` must match one of its unique `statuses[].id` values. The original snapshot in SQLite allows a missing project file to be recreated on ticket creation. Back up edited configs too.

## Develop

- `npm ci` installs development dependencies.
- `npm run check` runs TypeScript checking and SQLite tests, including a four-process write test. Run either part with `npm run typecheck` or `npm test`.
- `npm run test:e2e` runs real interactive Pi in isolated Rex sessions. See [testing](docs/testing.md).
