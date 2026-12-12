# Places workflow recipes

## Offline rehearsal (no model or network)

From the repository root with Node 26:

```sh
node examples/pipeline.ts
```

The [rehearsal](pipeline.ts) uses a temporary database and workspace, **not** your Places home. It loads [pipeline.json](pipeline.json), substitutes a throwaway directory, approves those two rules only in the disposable database, and drives the real ticket, claim and job services with scripted workers. It deletes the fixture afterward. No Pi process is required. Expect four lines:

```text
Dependency gate: no worker started.
Failure: staged edit discarded and claim released.
Manual retry: implementation saved. Awaiting review handoff.
Read-only review posted. Human decision required before Done.
```

A canceled job is not replayed when a prerequisite finishes. The example deliberately moves the ticket out of and back into the working column. A failed job is different: it can be retried after inspecting its effects. Review has read-only access even though the implementation worker could edit the file.

## Human-directed implementation and review

Leave global automation **off**. Use `/places` to create a ready ticket with clear acceptance criteria and move it to Todo. Replace `DEMO-2` below with your ticket key. The following are example **paid model prompts**, not shell commands:

1. In a Pi session opened in the intended workspace: “Use places-work on DEMO-2. Check its readiness, blockers and dependencies. Claim only that ticket. If eligible, move it to the working status, implement the change, report progress and run the relevant checks. On success summarize the evidence, move it to review and release the claim. If blocked, report why and stop.”
2. Inspect the diff and ticket comments. In a separate Pi session with access to the same changes: “Use places-review on DEMO-2. Verify the acceptance criteria independently. Post the evidence and remaining risks, release the review claim, and leave the final decision to me.”
3. Check the review before moving the ticket to Done. If a check fails, record the reason, correct the issue and request another review.

## Optional automatic handoff

Run `node examples/pipeline.ts --auto-review` to rehearse the same retry with an automatic move into review. Both agents are scripted. Without the flag, a simulated user makes the move.

For a real opt-in pipeline, follow the setup below with two edits **before approving**: add `"reviewStatus": "review"` to the implementation action (use the actual review status ID), and change the review rule's `when.source` from `"ui"` to `"agent"`. Keep the other filters and read-only reviewer tools. The implementation move now replaces the manual move in step 5. Review can consume model calls immediately after implementation, without a second confirmation. Inspect both reports and the diff yourself before accepting. To restore the manual gate, revert both edits and review the approvals again.

## Automated work with human handoffs

This version can **spend tokens, disclose ticket/file contents to a provider and edit a file**. Use a disposable workspace and synthetic data. The two [pipeline rules](pipeline.json) ship disabled with a deliberately invalid workspace placeholder. They automate each stage, not the decision to advance the ticket.

1. Create an isolated demo directory with an existing UTF-8 `note.md` containing `Draft`. Replace both `workspace` placeholders with that directory's canonical absolute path. Set exact Pi provider/model IDs. Adjust `when.to` to match the project's `working` and `review` status IDs if necessary.
2. Add the two objects individually via project Settings → `n`, or merge the array into the project's `hooks`. Keep them disabled. Give the demo ticket the property `recipe: "note"`, make it ready, and describe the required release note. The implementation rule accepts only UI moves into the working column. A tool move or direct creation in that status will not match.
3. Make a sample move with automation off. Press `p` on the rule to check the match. Review both instructions, file permissions and [agent limits](../docs/automation.md#independent-background-pi-agents). Only if you want real runs, enable each with `t`, approve it with Enter and `TRUST`, and enable global automation after checking all projects.
4. Resolve all dependencies, then move the ticket into the working column. Check Activity → `j` → `p` for the run and ticket comments for progress. If a job fails, inspect the diff before retrying. If a requirement is missing, explicitly block the ticket with a reason instead of repeatedly retrying.
5. Inspect `note.md` and the report. Move the ticket to review to start the independent read-only reviewer. Inspect its comment before deciding whether to move to Done. Revoke both approvals and disable the rules when finished.

## Other examples

- [Event listener](status-listener.ts) — displays the most recent move; see [events](../docs/events.md).
- [Node](record-event.mjs) and [PowerShell](record-event.ps1) — append a local record; see [command setup](../docs/automation.md#local-command-hooks).
- [Loopback receiver](webhook-receiver.mjs) — listens only on `127.0.0.1`; see [webhooks](../docs/automation.md#http-webhooks).
- [Markdown prompt](review-prompt.md) — for the [originating Pi session](../docs/automation.md#current-session-prompts).
- [Ticket-only background review](review-agent.json) — disabled; no file tools or workspace needed.
