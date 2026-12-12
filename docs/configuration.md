# Places configuration

`PLACES_HOME` overrides `~/.places`. The global `config.json` contains `version`, `defaults` and `automation.enabled`. Each new project copies the defaults into `projects/<numeric-id>/config.json`. Edit global defaults with `g` on Settings. Existing projects keep their own copies. The global automation switch controls [opt-in hooks](automation.md). Review configured rules before enabling it.

## Project selection

In Projects, press `n`, enter a stable key (e.g. `WEB`), a unique name, an optional absolute directory and a description. Ctrl+S saves and selects. Use `e` to rename or clear a directory. Archiving hides the project and releases claims without deleting its tickets. There is no project restore UI yet.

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
