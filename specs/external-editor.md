# Edit the composer draft in an external editor

## Goal

⌃G (Control+G on every platform) in the composer opens the current draft in the user's own editor,
waits until the editor is closed, and puts the edited text back into the composer, like Pi's
external editor and Git's `core.editor`. Long prompts can be written with the editor's own
tools.

## Behavior

- The shortcut is the composer-scoped command `composerOpenExternalEditor` (default `Ctrl+g`,
  rebindable in Settings → Shortcuts). It works only while focus is inside a composer editor. On
  macOS ⌃G is not used by the text system for anything the composer needs; the file viewer's
  Ctrl+G (Go to line, non-Apple only) is scoped to the viewer and does not conflict.
- The draft's Markdown (`getMarkdown()`) is written to a new private file and the editor is started
  on it. While it is open the composer shows "Editing the draft in your external editor. Close the
  editor tab or window to continue." and the draft is read-only.
- When the editor process exits with status 0, the file is read back (UTF-8, at most 1 MiB; one
  trailing newline added by the editor is removed) and replaces the draft (`setText`). A mention
  chip becomes its Markdown text, and runs of blank lines collapse to paragraph breaks. If the
  text is unchanged nothing changes. If the draft was changed in Orvlet while the editor was open,
  the draft is kept and the editor's text is copied to the clipboard with a toast saying so.
- A non-zero exit, a spawn failure or a file larger than 1 MiB leaves the draft unchanged and shows
  the reason as a toast. The session gives up after 6 hours ("The editor did not close"); the
  editor is not killed.
- The temporary folder (`mkdtemp` under `os.tmpdir()`, mode 0700, file `draft.md` mode 0600) is
  removed when the session ends. The draft is never logged; logs contain the editor's program name
  and exit status only.

## Which editor

The first usable candidate wins:

1. `$VISUAL`, then `$EDITOR`, read from Main's environment and, when both are unset there (apps
   started from the Dock get no shell variables), from the user's login shell environment captured
   once on first use with the existing capture (`captureLoginShellEnvSnapshot`, 4 s timeout). The
   value is split like a shell word list (single and double quotes, backslash escapes; no
   expansion, no shell) and run with the file path appended, with `execFile` (no shell).
2. The editor last chosen in **Open in** (the workspace editor button), when it supports waiting:
   VS Code `code --wait`, VS Code Insiders `code-insiders --wait`, Cursor `cursor --wait`, Zed
   `zed --wait`, Sublime Text `subl --wait`. The command is looked up on the login shell `PATH`,
   then inside the app bundle (for example
   `Visual Studio Code.app/Contents/Resources/app/bin/code`).

A `$VISUAL`/`$EDITOR` that is a terminal editor (`vi`, `vim`, `nvim`, `nano`, `pico`, `emacs`
without a GUI flag, `micro`, `hx`, `helix`, `kak`, `joe`, `ne`, `mg`, `ed`) cannot run without a
terminal window, so it is skipped with the hint below. If nothing is usable, ⌃G does nothing to
the draft and shows:

> No external editor is set. Set VISUAL or EDITOR to a command that waits (for example
> `code --wait`), or choose VS Code, Cursor, Zed or Sublime Text in Open in.

## Ownership

- Main runs the editor (`packages/desktop/src/main/externalEditor.ts`) behind the platform method
  `editTextInExternalEditor({ text, preferredEditorId })`, because it starts a GUI process on the
  user's behalf, like **Open in**. The pure parts (command resolution, word splitting, terminal
  editor detection, the session with its temporary file) live in
  `packages/shared/src/externalEditor.ts` (resolution) and
  `packages/services/src/system/externalEditorSession.ts` (file round trip), so they are unit tested
  without Electron.
- One session per window at a time; a second ⌃G while one is open shows "The editor is already
  open".
- Remote workspaces: the editor always runs on this Mac; only the draft text travels.

## Verification

`packages/services/test/externalEditor.test.ts`: word splitting, `$VISUAL` before `$EDITOR`,
terminal editors skipped, the preferred-editor fallback table, the no-editor hint, and a round trip
with a fake editor script (a Node script that rewrites the file and exits 0; one that exits 1; one
that writes more than 1 MiB), including removal of the temporary folder. No GUI application is
opened by any test. Real app: ⌃G with `VISUAL` set to the fake editor script in the isolated
profile, with screenshots.

### Real GUI editor acceptance

A disposable source-desktop profile may select macOS TextEdit through the
existing `VISUAL` command (`/usr/bin/open -W -n -a TextEdit`). The normal composer
Control+G path must create a private draft, make the composer read-only, and
wait for the dedicated editor instance to close. Edit/save/close uses the actual
native editor interface; the fixture must never replace the platform method or
rewrite the draft on the editor's behalf. The returned text must be visible in
the editable composer without dispatching a model turn, and the owned temporary
draft directory must be removed. An unchanged second round must preserve the
draft. Existing user editor preferences and documents are not part of this test.
On 27 September 2026 the two real GUI rounds passed in the isolated source app
(`NaXqlG` receipt). Native accessibility observations confirmed the exact private
draft URL in TextEdit, saved changed text, and the returned editable Orvlet draft.
The observer fixture `scripts/verify-external-editor-host.mjs` recorded 0700/0600
permissions, read-only composer state while editing, no model requests, cleanup,
and unchanged second-round behavior. Five existing focused tests also passed.
See `docs/parity-v39-verification.md` for the scope and first fixture failure.

## Open in editor

The workspace **Open in** button, file links in messages, the file tree, the Git pane and the preview
open a path in an installed app (`openInEditor`, Main):

- **Detection.** An app counts as installed when its bundle exists (`/Applications/…`, the system
  Terminal and Finder paths); its icon is read from the bundle. The list is `MAC_EDITOR_DEFS` in
  `packages/desktop/src/main/editorOpenPlan.ts`. Orvlet's desktop app targets Apple Silicon macOS
  (`darwin-arm64`) only (`specs/standalone-desktop.md`).
- **Commands.** The editor's command-line tool is tried first, then `open -a <app> <path>`. A file
  link with a position (`path:12`, `path:12:4`, `path#L12`) opens at that line and column where the
  editor supports it: VS Code, VS Code Insiders and Cursor get `--goto path:line[:col]`, Zed and
  Sublime Text `path:line[:col]`, JetBrains IDEs `--line N [--column C] path`; other apps, folders
  and the `open -a` fallback get the path alone. Finder reveals files and bundles and opens verified ordinary folders.
- **Safety.** Arguments are passed as an array (no shell). A local path must be absolute, so a path
  can never be read as one of the editor's options. A remote SSH path opens only in VS Code (Remote
  SSH `--folder-uri`/`--file-uri vscode-remote://ssh-remote+<authority>/path`); other apps refuse
  it instead of opening a local path of the same name; WSL paths are refused on macOS.

Verification: `tests/open-in-editor.test.ts` covers detection against a list of existing bundles,
the argument building for each editor family with and without a position, the VS Code Remote SSH
URI (alias, user, port, encoding), the refusals, Finder, and the message link carrying the line and
column from `resolveMarkdownFileLink` into the open options.

The message link helpers can also be imported in a non-DOM process for verification.
Importing the renderer must not require a global `document`: the math-copy handler
installs only when a document is available. In a renderer, its existing single
document-level listener continues to preserve formulas as TeX on copy.

## Reveal in file manager and open in the default app

- **Reveal** (`openInFileManager`, `PlatformChannels.OpenInFileManager`, Main
  `openPathInFileManager`): the path is trimmed, normalized and resolved with `realpath` (a path
  that cannot be resolved is still tried as given). On macOS only verified ordinary directories
  use `open <path>` with Finder and guarded shell fallbacks. Files, unknown targets and bundles
  use `open -R` exclusively. A failed reveal reports the error without trying to launch the item.
  Main checks both supplied and resolved names for normalized package extensions and bidirectional controls.
  A `Contents/Info.plist` also identifies a package. Ordinary project folders such as `next.js` open directly.
  Other platforms use `shell.openPath`. An empty path is refused. The Finder entry of **Open in** applies the
  same classification before choosing `shell.showItemInFolder` for a reveal or `shell.openPath` for a folder.
- **Open in the default app** (`PlatformChannels.OpenExternalFile`, Main `openPathInDefaultApp`):
  the same trimming and `realpath`, then `shell.openPath`; its error text is returned as
  `{ success: false, error }`. An empty path is refused without calling the shell.
- Verification: `tests/reveal-and-open-default-app.test.ts` runs both functions and the Finder
  entry against real files and a symbolic link, with `shell` as a recording stand-in and a
  recording `open` command first on `PATH`, so nothing is launched.

## Executable and script-runner open confirmation (row 3310)

Opening an executable or script file through the OS file association (`shell.openPath`) or handing
a file to a macOS terminal/script-runner application executes commands rather than viewing data.
Main is the sole enforcement point so renderer requests cannot bypass the check.

- **Guard module.** `packages/desktop/src/main/file-open-apps/executableOpenGuard.ts` owns the
  classification and native English confirmation dialog:
  - **Executable path check (`isExecutableFilePath`).** Resolves symbolic links with `realpath` and
    checks both the supplied path and its resolved target. A path requires confirmation when any of
    the following hold:
    1. Either the supplied path or its resolved target contains Unicode bidirectional spoofing or
       override control characters (`U+061C`, `U+200E`, `U+200F`, `U+202A`–`U+202E` including RLO,
       or `U+2066`–`U+2069`).
    2. Its NFKC-normalized, trimmed, lowercased final extension is in the platform's executable and
       script table, including macOS package bundle directories (`.app`, `.workflow`, `.scptd`,
       `.action`, `.pkg`, `.mpkg`) as well as `command`, `tool`, `terminal`, `scpt`, `applescript`,
       `fileloc`, `inetloc`, `webloc`, `mobileconfig`, `osax`, `prefpane`, `desktop`, `appimage`,
       `jar`, `sh`, `bash`, `zsh`, `csh`, `ksh`, `fish`, `run`, `bin`, `py`, `rb`, `pl`, `mjs`,
       `cjs`, `js`, `ts`, `ps1`, `bat`, `cmd`, `exe` on macOS (and `desktop`, `appimage`, `jar`,
       `sh`, `bash`, `zsh`, `csh`, `ksh`, `fish`, `run`, `bin`, `py`, `rb`, `pl`, `mjs`, `cjs`,
       `js`, `ts`, `ps1`, `bat`, `cmd`, `exe` on Linux); or
    3. The resolved target is a regular file with any POSIX executable permission bit
       (`mode & 0o111`) set, or an extensionless regular file beginning with a `#!` shebang header
       (checked via a bounded 2-byte read on regular files only). Plain directories are never
       flagged by their directory search bit.
  - **Script-runner application check (`isScriptRunnerApplication`).** On macOS, identifies apps
    that execute files passed to them by bundle identifier (with or without a `darwin-bundle:`
    prefix): `com.apple.Terminal`, `com.googlecode.iterm2`, `com.apple.ScriptEditor2`,
    `com.apple.Automator`, `com.mitchellh.ghostty`, `dev.warp.warp-stable`,
    `net.kovidgoyal.kitty`, `org.alacritty`, and `com.github.wez.wezterm`.
  - **Confirmation dialog (`createExecutableFileOpenConfirmer`).** Displays an English-only native
    warning box titled `Orvlet` naming the file (with any bidirectional control characters stripped
    from the displayed name so RLO filenames cannot spoof the prompt), with **Cancel** as both the
    default button (`defaultId: 0`) and Escape button (`cancelId: 0`), and **Open anyway** as
    button `1`.
- **Wired call sites.** Main enforces the guard before every default file handoff in
  `openPathInDefaultApp` and `openPathInFileManager` (`desktopMainIpcHelpers.ts`), `runLocalFileAction`
  for `action: "open"` (`localFileAction.ts`), and `openInEditor` (`openInEditor.ts`, covering both
  `openPath` steps and opening a non-directory file in a macOS script-runner entry). Ordinary
  directories, `showItemInFolder` reveals, and non-executable files (such as `.md`, `.png`, `.pdf`,
  `.txt`) are unaffected.
- **Failure semantics.** Fails closed: if the user selects Cancel, dismisses the dialog, or the
  native dialog is unavailable or throws, the default opener (or the script-runner launch) is not
  called, and the helper returns `{ success: true, cancelled: true }` (or `{ ok: true, cancelled: true }`
  from `runLocalFileAction`).
- **Linux handoff.** Electron 41 can start the handler without settling `shell.openPath`.
  After the same checks, Main converts an existing absolute path with `pathToFileURL`
  and submits that local URL to `shell.openExternal`. Caller-provided URLs are never accepted
  here. Local file actions use the same platform for inspection and handoff.
  The same handoff applies to opening the app log folder, font directory, verified update
  package and managed engine install log. Success means the desktop launcher started. A failed handoff is reported once.
- **Verification.** `packages/desktop/test/executableOpenGuard.row3310.test.ts` verifies direct
  executables, symlink targets, NFKC lookalike extensions, executable-bit files, non-executable
  directories, macOS script-runner bundle IDs, safe non-executable files, Cancel-default and
  unavailable-dialog fail-closed rejection, explicit confirmation, and wiring across
  `localFileAction.ts`, `desktopMainIpcHelpers.ts`, and `openInEditor.ts`.
  The desktop fixture exercises an attached native sheet with signal cancellation and records
  the other prompts. A recording `open` command verifies reveal arguments and cancelled runner launches.
  A separate Electron test runs the local file action with a disposable text file. Check Escape,
  Cancel and Open anyway in native dialogs. Only the last choice may reach the opener. On Linux
  press Return to verify the Cancel default. On the Mac verify Open anyway is never the default and
  observe the handoff in the test process. On Linux use an isolated display and a private desktop
  handler that records the file path without running it.
  Script Editor and Automator match the bundle classifier. Their raw IDs
  are outside the editor catalog and must be refused before launch.
