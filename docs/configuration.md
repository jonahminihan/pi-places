# Places configuration

`PLACES_HOME` overrides `~/.places`. The global `config.json` contains `version`, `defaults` and `automation.enabled`. Each new project copies the defaults into `projects/<numeric-id>/config.json`. Edit global defaults with `g` on Settings. Existing projects keep their own copies. The global automation switch controls [opt-in hooks](automation.md). Review configured rules before enabling it.

## Example global file

This is a complete `config.json` for a **new test home**. Use strict JSON without comments or trailing commas. The example keeps automation off and uses the built-in status IDs so that no hook changes are needed when you change a label.

```json
{
  "version": 1,
  "automation": { "enabled": false },
  "defaults": {
    "statuses": [
      { "id": "backlog", "label": "Ideas" },
      { "id": "todo", "label": "Queued" },
      { "id": "inprogress", "label": "Building" },
      { "id": "review", "label": "Check" },
      { "id": "done", "label": "Released" }
    ],
    "initialStatus": "backlog",
    "workflow": {
      "available": ["todo"], "working": "inprogress",
      "review": "review", "completed": ["done"]
    },
    "board": { "showIds": true, "showReady": true },
    "hooks": []
  }
}
```

- `version` is the config format, not the SQLite schema version. `automation.enabled` is a live global gate: only the boolean `true` enables jobs, not the string `"true"`. Other defaults are copied once, not merged at read time.
- `initialStatus` is used when creation omits a status. A status ID is a stable config key, not its translated display label. `workflow.available` lists statuses in claim priority order. `working` and `review` identify explicit handoff roles. `completed` controls dependency satisfaction and completed-column history. A status does not, by itself, mark a ticket ready or clear a blocker.
- Project files contain the **contents** of `defaults`, not the wrapper. Project keys like `WEB` remain stable when a project is renamed. `WEB-42` is a ticket key, not a numeric project ID. Do not rename `projects/<numeric-id>` to the project key.
- An existing project file wins over global defaults. If the file is missing, Places can reconstruct the creation snapshot from SQLite; later manual edits are not recovered. Restore a backup instead of deleting a file to reset it.

## Project selection

In Projects, press `n`, enter a stable key (e.g. `WEB`), a unique name, an optional absolute directory and a description. Ctrl+S saves and selects. Use `e` to rename or clear a directory. Archiving hides the project and releases claims without deleting its tickets. There is no project restore UI yet.

The New project form fills **Directory (optional)** with Pi's current working directory. Edit it or press `Ctrl+U` in that field to create a directory-free project. Editing a project keeps its saved directory, including a blank one.

Enter selects a project for the current Pi session branch. `u` clears this override. Directory selection uses the closest matching parent of Pi's working directory; equal matches require manual selection. Directory comparisons respect segment boundaries and Windows casing. A directory-free project never captures other sessions.

## Example project file

```json
{
  "statuses": [
    { "id": "todo", "label": "Queued", "color": "blue" },
    { "id": "building", "label": "Building" },
    { "id": "qa", "label": "Review" },
    { "id": "done", "label": "Released" }
  ],
  "initialStatus": "todo",
  "workflow": {
    "available": ["todo"], "working": "building",
    "review": "qa", "completed": ["done"]
  },
  "fields": {
    "projects": { "repository": { "type": "url", "label": "Repository" } },
    "tasks": {
      "priority": { "type": "select", "options": ["low", "high"], "default": "low", "showOnCard": true },
      "estimate": { "type": "number", "min": 0 }
    }
  },
  "board": { "showIds": true, "showReady": true }
}
```

To use this example as a template, place the object under `defaults` in the global file. Do not replace a live project's statuses without first migrating its tickets. Press `r` to reload after manual edits. JSON parse errors identify the file. If an external change conflicts with an open form, cancel it, reload and reapply the change. Settings writes replace a complete file atomically and preserve unrelated keys.

## Status changes

Status order is array order. Use `j`/`k` on a status row to reorder. Enter edits the label and color without changing the ID. The board maps `gray`, `blue`, `yellow`, `green`, `red` and `magenta` to Pi theme colors; other values use the theme default. In Workflow enter IDs, not labels; available and completed are comma-separated lists. Completed statuses cannot be available for claims.

Removal deliberately has two separate steps. On an occupied status, `d` shows the number of tickets including archived tickets. Enter an existing destination ID and type `MOVE` to confirm. The entire move is one database transaction, with history per ticket. Both statuses remain valid if interrupted. Check the result, adjust workflow and hook references, then `d` on the empty status and confirm with `y`. A new ticket in the old status prevents deletion. Unknown statuses introduced by hand editing are still shown on Board; add the original ID back to manage them.

## Custom fields

Choose **Add field for tasks** or **Add field for projects**. Use a stable key and one of `string`, `text`, `number`, `boolean`, `select`, `multiselect`, `date`, `url`, `json`. Enter options as comma-separated values, booleans as `true`/`false`, dates as `YYYY-MM-DD`, and defaults as JSON (including quotes for string defaults). Multiselect values are JSON arrays. Numeric bounds are inclusive. Removing a definition retains the stored property; changing a type does not rewrite older values.

Project and ticket forms generate inputs from the relevant definitions. `text` uses a multiline editor; booleans and selects accept ←/→ to cycle values. Use a JSON array for multiselect. The quick ticket command only supplies a name, so use `n` on Board when required fields lack defaults. `showOnCard` displays a field on cards as space permits; the detail view shows all properties.

## Troubleshooting

| Symptom | Check |
|---|---|
| Empty board after opening another terminal | Check `PLACES_HOME` in that shell before starting Pi. It must refer to the same local data directory, not a SQLite file. Check the footer, explicit project selection and active board filters. |
| Global edits had no effect | Switch Settings back to project scope with `g`. Existing projects keep their snapshots. Use `r` to refresh after editing files externally. |
| `SyntaxError: invalid JSON` | Open the named file at the reported position, if available. Check double quotes, commas, and escaping of Windows backslashes. Do not paste secret-bearing files into a ticket. |
| Unknown status or missing column | Restore the original status ID, check `initialStatus`, workflow roles and all `when.from`/`when.to` references, then perform the two-step migration above. |
| Required field or invalid option | Check field names, types, unique string options and JSON defaults. Required fields without defaults must be supplied at creation. Validate older properties before changing field types. |
| Ready but not claimable | Check the status role, explicit block, unresolved dependencies, archive state and any unexpired claim. A completed prerequisite that reopens blocks work again. |
| Hook does not run | `hooks` must be an array of objects with distinct IDs. In project Settings press `p` on a rule. Check global and rule switches, event and source filters, exact definition approval and Activity → Jobs. Dry runs do not execute actions. |
| Stale form or failed migration | Cancel, reload and compare the current data before retrying. A completed first migration step leaves both status definitions intact until you remove the empty one. |
| Database locked or unsupported schema | Stop conflicting writers, check the local filesystem and Pi versions, and follow the [backup and upgrade guide](../README.md#backup-restore-and-upgrades). Do not remove WAL files or manually lower the schema version. |
