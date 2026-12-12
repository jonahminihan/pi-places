# Terminal integration tests

Run `npm run test:e2e` from the repository root. This opt-in smoke test uses real interactive Pi in a separate Rex terminal, not a simulated renderer. No npm dependencies, Rex client Remote Control, agent skill installation, or model prompts are needed. Tested on Windows with Node 26, Pi 1.10.0 and Rex 1.0.2-preview.3 (API 41).

## Prerequisites

- Run on the local machine with `rex` on PATH and its **local** server already running. Check `rex version` and `rex whoami`. Don't point the CLI at a remote host: the test uses local paths.
- Pi's installer normally provides `~/.pi/agent/bin/pi-launcher.js`. For a different installation, set `PLACES_PI_LAUNCHER` to the absolute path of Pi's JavaScript CLI entry point, not a `.cmd` or shell wrapper.
- The package test runs `/places` and verifies project creation, ticket creation, listing and committed events using the temporary `pi.home` path. The page tests create a directory-free project, switch between all four pages, edit a status, resize to 48×20, check selection on reopening, and exercise a light-theme rename, discard, filter, settings scope and archive flow. The baseline smoke test checks Pi's built-in English `/settings` menu. If Pi changes its startup or settings text, check the last live frame in the failure before changing the assertions.

## How it works

`tests/e2e/rex.mjs` creates a unique temporary workspace with separate Pi config and `PLACES_HOME`. Pi starts offline with ephemeral sessions and automatic extension, tool and context loading disabled. Offline suppresses startup network checks; it is not a network sandbox. Only send known local commands and keys. Don't pass secrets with Rex `--env`, which persists values with the terminal.

1. `rex new --json --shell=none` starts Node and Pi directly, without switching the visible client. Every input and screen request explicitly targets **both** returned session and block IDs. Never fall back to the current pane.
2. `rex send` enters literal text, `rex send-key` drives the TUI. Wait for the intended state before each action. The test checks the command, navigation, selection across a 120×40 → 80×24 resize, and Escape back to the editor.
3. `rex block call ... format` with `area.from = {"tag":"active","x":0,"y":0}` reads just the live screen. `rex capture` includes scrollback, so it can match an already closed dialog. For visual diagnostics, capture the test block with `--format=html` or `--format=vt` while it's running.
4. `rex block call ... resize` requests rows and columns on the unattached test block. Check both the re-rendered text and `size`. Don't attach a client to a running test: client ownership can defer resizing.
5. Node test teardown kills only the newly created session and removes its temporary directory, including after assertion failures. If interrupted externally, verify the test workspace and IDs before manually closing any orphan. Never restart the server to clean up a test.

## Storage recovery

`node --test tests/backup.test.ts` runs the backup CLI with a temporary `PLACES_HOME`, keeps a separate WAL connection open, and verifies a restore to a fresh directory. It checks ticket numbering, comment snapshots, config and script files, disabled automation, cleared trust and claims, job reconciliation, checksum failures, existing destinations and concurrent writes. Never use a production home as a test fixture.

## Persisted Pi sessions

`node --test tests/e2e/sessions.test.mjs` opts out of the usual `--no-session` behavior. It creates three temporary JSONL conversations with `SessionManager`, appending a fixture user message directly through the storage API so Pi flushes the file. No message is submitted to a model. Two Rex instances share the workspace and Places database but use distinct session files and Pi config directories. The test checks explicit selection against a directory match, actual `/reload` using a fresh extension marker, branch navigation without summarization, session switching, clearing a selection, and restarting a process with `--session`. It checks both the live footer and the persisted branch entries. `session-probe.ts` supplies only test commands and a status marker.

## Agent tools and skills

`node --test tests/tools.test.ts` invokes the registered tool callbacks through Pi's argument validator with isolated session identities. It checks project boundaries, event parity, version conflicts, claims, paging, and handoff through a project with custom workflow IDs. `node --test tests/e2e/agent.test.mjs` loads the package in Rex with built-in tools disabled and a test-only probe command to verify active tool and skill discovery. Neither test sends a model request. They verify registrations and mechanics, not LLM decisions or progress timing. Ask before a live model-driven trial.

## Extending coverage

Pass `startPi(t, { extension: absoluteEntryPath })` to load only the package under test. Wait for a Places-specific readiness marker before sending `/places`. `tests/e2e/board.test.mjs` tests card moves, canceled drops, reorder, multiline fields, comments, archive/restore, narrow layout, completed paging and reopening. A separate Node connection edits the Rex fixture's database while the board is open to verify refresh and stale edit/drop handling. Run just these cases with `node --test tests/e2e/board.test.mjs`. Pair frame checks with assertions against the temporary database. Use separate render tests for many dimensions and manual Rex checks for fonts, flicker and perceived responsiveness. Consider a separate PTY plus emulator backend only for environments without Rex.

## Event delivery and command hooks

`node --test tests/events.test.ts` covers rollback, cursor behavior, stale leases, ambiguous delivery, trust changes, retries, timeouts and cancellation. `node --test tests/e2e/events.test.mjs` shares **one temporary Places home** between three isolated Pi sessions. A test-only listener counts local and remote deliveries. The test approves the local Node example through Settings and checks that one JSON record lands under the temporary home. Webhook cases start HTTP listeners on ephemeral `127.0.0.1` ports only. They check definition approval, credential redaction, redirects, timeouts, cancellation, idempotent retries and real Pi delivery to `examples/webhook-receiver.mjs`. Prompt tests use a recording sender, not a model: they check runtime and session identity, idle versus busy delivery, content-based template approval, loop suppression, failure redaction and expiry. Rex verifies review of the example Markdown prompt and revocation without triggering the rule. This does not test a live model response. No test requires an external service or a model.

## Offline release check

`node --test tests/release.test.ts` validates the JSON examples in the automation guide and runs three bridge instances against one temporary project. Manual moves create no jobs while automation is off, including after local approval. After opt-in the same transition reaches each listener, but each configured action runs once. The command writes a temporary file, HTTP stays on loopback, the prompt sender records locally and the agent is scripted. This tests routing, not provider behavior. `tests/events.test.ts` also simulates a receiver committing an effect before losing the response and deduplicating the next request by its stable key. Run the separate Rex suite for actual concurrent Pi processes.

## Background agents

`node --test tests/agent.test.ts` creates real in-memory Pi SDK sessions with a temporary credential path and network catalog refresh disabled. The multi-turn test replaces the model stream with scripted responses before any prompt. It checks actual SDK tool invocation and turn budgets without contacting a provider. Other tests simulate running agents, competing workers, timeout, cancellation, stale claims, progress and interrupted writes. Rex approves a rule with a nonexistent model and checks that an unready ticket never passes the claim gate. Ask before trying the separate live workflow in [automation.md](automation.md).

References: [Rex agents](https://www.superlogical.com/rex/docs/automate/agent-skill), `rex skill show`, `rex block call --help`, `rex api describe com.superlogical.terminal.format`, `rex api describe com.superlogical.terminal.resize`.
