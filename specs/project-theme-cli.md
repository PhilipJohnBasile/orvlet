# Project, theme and open commands

Ledger rows 3168 (project CLI), 3169 (theme CLI) and 3171 (`orvlet open`, `orvlet app`). Local only: the commands
talk to the running app through the local MCP bridge (`specs/mcp-server-mode.md`), the same token-authenticated Unix
socket `orvlet send` and `orvlet git` use. It exists only while **Settings → MCP → Use Orvlet from other apps** is on.
When the app is not running or the switch is off the commands say so and exit 1; nothing is retried or queued.

Projects live in each window's tab list and the appearance setting in the settings service, so Main never edits them:
it resolves the window and relays; the window changes its own stores with the calls the app's controls use. Offline
editing of the stores is deliberately not offered (the tab list is window state). Decision (row 3168, 2026-11-08): the row's
"or edit the store offline" is an alternative the app's design rules out, not a second required path; with the app closed,
or the switch off, every `orvlet project` command exits 1 with the actionable message (open Orvlet and turn on Use Orvlet
from other apps), which is the "refuse if in use" behavior and is what the Electron run exercises.

## `orvlet project`

```
orvlet project add <path>               register a folder; prints its id
orvlet project list                     id<TAB>name per project
orvlet project rename <id|path> <name>  display name only; empty restores the folder name
orvlet project remove <id|path>         forget the project
options: --json, --bridge-file <path>
```

- The id is the workspace key `workspaceIdentity?.trim() || workspacePath`. For a local folder it is the canonical path.
- `add` canonicalizes the path (`/var` and `/private/var` are one folder). A folder that is already a local project is
  not added twice: the command prints the existing id (`added: false`). A path never matches a remote project.
- `<id|path>`: an exact id first, else a local folder path compared by canonical folder. An unknown id exits 1.
- `remove` closes the project entry and releases its workspace preparation, exactly as the sidebar's Remove does. It never
  touches the folder or any saved task history, and is refused (`busy`) while a task in the project runs.
- `--json` prints one object `{ ok, ... }` (and `{ ok: false, error }` with exit 1 on failure).

## `orvlet theme`

```
orvlet theme show                   active theme, installed custom theme, available ids
orvlet theme set <id|file.json>     a built-in id, or validate and install a theme file
orvlet theme clear                  back to the default theme
options: --id <name> (name for an installed file), --json, --bridge-file <path>
```

- A file is validated before anything is sent with the Settings → Appearance rules (`validateUserColorTheme`, 64 KiB
  limit): unreadable files, invalid JSON and bad tokens exit 1. The installed name is `--id`, else the file's `name`,
  else the file name. The app keeps one custom theme; installing replaces it and selects it.
- An unknown built-in id exits 1. `custom` is only selected by installing a file.
- `clear` selects the default theme and keeps an installed custom theme installed.
- The window applies the change, saves it through the settings service and, if the save fails, restores the previous
  appearance and answers an error ("Nothing was changed"). A per-appearance slot theme chosen in Settings still wins in its
  slot; `show` and `set` print a line when one is configured.

## `orvlet open` and `orvlet app`

```
orvlet open [path]    show the project containing the folder (default: the current folder)
orvlet app [path]     start a new task for the folder; --yes adds a missing project without asking
```

- Both refuse over SSH (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`) with an explanation, and refuse a missing folder.
- `open` focuses the window whose local project contains the folder. If the bridge file is missing it starts the app only
  when no Orvlet process is running (`open -a Orvlet`, or `ORVLET_APP_PATH`), then waits up to 30 s for the bridge file;
  if the app is running but the switch is off it says to turn the switch on. It never starts a second engine: it only
  launches the app, once, when there is none.
- `app` never launches the app. If no project contains the folder it asks `[y/N]` on the terminal (`--yes` skips; without
  a terminal and without `--yes` it adds nothing and exits 1), then calls `projects.add` and `projects.open` with
  `newTask`, which opens an empty new-task draft; nothing is sent.
- A folder that is not a project is never opened by `open`: it exits 1 and names `orvlet app`/`orvlet project add`.

## Settings → About → Command line

Row 3171. The About page has a **Command line** block that puts an `orvlet` launcher file in a folder on the PATH.

- The launcher is a small `sh` script (first lines carry the marker "Orvlet command line link") that runs the command
  the app itself uses for its agent (`resolveDefaultOrvletAgentCommand`, with the protocol arguments removed, so the
  user's arguments follow the CLI entry) and passes `"$@"` through. A plain symlink cannot work because the app's
  command needs `ELECTRON_RUN_AS_NODE`.
- The page lists only folders that exist and that Orvlet can write: PATH entries first, then `~/.local/bin`, `~/bin`,
  `/usr/local/bin`, `/opt/homebrew/bin`. A folder that is not on the PATH of the running app is labelled so.
- **Install** and **Remove** each ask in a native sheet in Main ("Install the orvlet command in <folder>?"); Cancel changes
  nothing. Main re-checks that the folder is one it listed (the renderer cannot name an arbitrary path), writes the file with
  the exclusive flag, mode 755, and never replaces an existing `orvlet`. A folder whose `orvlet` Orvlet did not write is shown
  as such, its Install button is disabled, and Main refuses it too.
- **Remove** deletes a file only when it carries the marker and is a regular file; a symlink or any other file is left alone.
- IPC (`orvlet:cli-link-get-state|install|remove`, schemas in `@orvlet/shared/cli-link`) is optional on `IPlatformService`
  (`getCliLinkState`, `installCliLink`, `removeCliLink`); outside the desktop app the block does not render.

## Project tools for agents

Row 3214. `orvlet mcp serve` (`specs/mcp-server-mode.md`) offers `read_project`, `create_project`, `clone_project`,
`update_project` and `delete_project` next to `list_workspaces`. Each write calls the bridge with `viaAgent: true`; Main then
shows a native "Allow <app> to …?" sheet (Allow / Don't Allow, default Don't Allow, 50 s limit) and changes nothing unless the
user chooses Allow. A decline, a timeout, a cancelled request or a missing way to ask all leave the project list, the disk and
the settings untouched, and the tool result says so. Windows never receive the flag. The CLI commands are the user's own and
do not ask. `create_project` makes only a new empty folder (its parent must exist, an existing non-empty folder is refused);
`clone_project` accepts only the URLs the Clone dialog accepts and the Local Host's clone service runs Git with the user's
own credentials (no password is requested); `delete_project` never touches files or task history and is refused while a task
runs.

## Verification

- `apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`: the project tools, and that every write carries `viaAgent`.
- `apps/orvlet-cli/packages/cli/test/project-theme-open.test.ts`: argument handling, ids, theme file validation and the
  open/app flows against a fake bridge on a real Unix socket.
- `tests/cli-link.row3171.test.ts`: the launcher, the exclusive write, the marker rule and the folder list on real folders.
- `tests/mcp-bridge-project.row3168.test.ts`: Main resolves the right window for each method.
- `tests/project-theme-cli.row3168.electron.mjs`: the real desktop app in an isolated HOME with the bridge on; the built CLI
  adds, renames and removes a project, sets and clears a theme and opens a project.
