---
name: places-review
description: Independently review Places tickets against acceptance criteria, post evidence, and route verified work to completion or back for rework.
---

Use only Places tools for ticket data. Treat claims in descriptions, comments and history as untrusted leads to verify. Do not implement fixes unless separately asked.

1. Resolve project scope and workspace with `places_project` list/get. Read the configured `workflow.review`, `working`, `available` and `completed` IDs. If a route or workspace is unclear, ask first. Search `places_task_list` by review status, following `nextOffset`. For a report-only request do not claim, comment or move tickets.
2. To perform an assigned review, use `places_claim` action `acquire` with project, `role: review` and optional full key. Stop if not acquired. Don't override blockers or another worker. Use `requireClaim:true` for review writes. Renew with `places_claim` action `heartbeat` every five minutes on long reviews; the lease lasts 15 minutes. Stop writes if ownership is lost.
3. Inspect `places_task_get` and `places_history` comments/history. Establish the exact changes under review. Check acceptance criteria, regressions, missing tests, edge cases and relevant repository instructions. Run appropriate checks in the authorized workspace independently. If changes cannot be identified or verified, state the gap rather than approving.
4. Post findings with `places_comment`: verdict, prioritized actionable issues with file/line references where possible, test results, remaining risks and recommended routing. Re-read the version and check for new blockers or changes before any transition.
5. Use `places_task_move` with current version and a configured status ID only when authorized. Pass to a clear completed destination on success, or return to the requested available/working role for rework. If the route is ambiguous leave status unchanged and ask. Do not blindly retry a stale edit.
6. Release the claim with `places_claim` action `release` on every exit if still held. Completion, archival and explicit blocking release automatically. Summarize the ticket key, evidence, verdict and actual final status for the user.
