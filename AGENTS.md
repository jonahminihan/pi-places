# Working on Places

Places is a local-first project and ticket manager for Pi. Start with [ROADMAP.md](ROADMAP.md) for agreed behavior and progress. Read [docs/testing.md](docs/testing.md) before changing the terminal harness.

## Get started

From PowerShell on the development machine:

```powershell
cd C:\Users\jonah\dev\places
git status --short
node --version
pi --version
rex version
rex whoami
npm ci
npm run check
npm run test:e2e
```

Use Node 26, Pi and a running **local** Rex server. The smoke test needs no npm install, model credentials or Rex client Remote Control. If Pi isn't installed in the default location, set `$env:PLACES_PI_LAUNCHER` to the absolute path of its JavaScript CLI entry point (not `pi.cmd`).

See [README.md](README.md) for the sandbox and supported `/places` commands. `npm run check` runs `npm run typecheck` and `npm test` (including multiprocess SQLite tests); Rex is separate. To start development, pick the next unchecked roadmap item unless the user specifies a different task. Verify it, then update the checklist. Keep these instructions current as commands change.

## Test a change

- Run `npm run test:e2e` before and after terminal changes. The baseline test in `tests/e2e/rex.test.mjs` opens **Pi's built-in `/settings`**, moves the selection, resizes from 120×40 to 80×24 and closes the menu. The package test also exercises `/places`, project and ticket creation, listing and persisted events.
- For Places UI tests, reuse `startPi(t, { extension: absoluteEntryPath })` from `tests/e2e/rex.mjs` once the extension exists. Wait for a Places-specific ready state. Use `pi.send()` for text, `pi.key()` for keys and `await pi.waitFor(description, predicate)` for visible state changes. Avoid fixed sleeps. Check the resulting database records and events for mutations, not just the screen.
- When a test fails, inspect the last live frame in the timeout error. `rex capture` includes scrollback; use the harness's `pi.screen()` for current-screen assertions. See the testing guide for diagnostics and cleanup.
- Test core behavior separately from Rex. Use real temporary SQLite databases and separate processes for concurrent writes and claims. Keep UI, tools and skills on the same transaction and event path.

## Isolation rules

- Keep test data in unique temporary directories. Honor `PLACES_HOME` for all Places paths; never seed, migrate or delete the user's `~/.places` during tests.
- The harness creates its own Rex session and temporary Pi config. Always target both returned session and block IDs. Never send input to the current pane, switch the user's focus, or kill unrelated sessions. Register cleanup even for failed assertions.
- Use local commands and simulated agent runners by default. Pi's `--offline` disables startup requests, not all networking. Ask before running model-consuming tests or sending data to external services. Keep `tests/live/run.ts` separate from all default test scripts. `npm run test:live -- --confirm-subscription` consumes ChatGPT quota and requires explicit permission for each new trial batch; see [live trials](docs/testing.md#live-subscription-trials).
