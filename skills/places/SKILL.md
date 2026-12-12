---
name: places
description: Explain how to create projects and tickets with the Places Pi extension.
---

Give the user the appropriate interactive Pi commands. These are slash commands, not shell commands. Never modify the database directly or claim to have run a command on the user's behalf.

- `/places` opens the unified UI. Use Tab to switch between Board, Projects, Activity and Settings, and Esc to go back. Board is currently read-only.
- `/places projects` opens Projects. Press `n` to create, `e` to edit, Enter to select, or `u` to use directory matching. `/places list` prints a project list without opening the UI.
- `/places settings` edits statuses, fields and workflow roles. Press `g` for global defaults. Ctrl+S saves a form.
- `/places project new PL Places` creates a project with stable key PL and name Places. Use a short unique letter-led alphanumeric key.
- `/places task new PL Write documentation` creates a ticket in PL using the project's initial status. It starts unready.
- `/places tasks PL` lists the 20 newest tickets for PL.

Use the requested project key; ask if ambiguous. Agent mutation tools are not yet available.
