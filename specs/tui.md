# Terminal UI preferences: resume picker, status line, terminal title, keymap and Vim mode, notifications, syntax theme

The full-screen terminal UI (`orvlet` / `orvlet tui`, `apps/orvlet-cli/packages/tui`) gets a
searchable resume picker, a configurable status line, a keymap file with a Vim mode for the input,
terminal notifications and a syntax-highlight theme setting. Everything is local: no desktop
dependency, no network, no telemetry.

Cleared-draft restore, prompt-history search (Ctrl+R), several skills per `/skill`, the leader key,
raw scrollback, the footer pet and the screen-reader front end are specified in
`specs/tui-v508-terminal-additions.md`.

The warnings viewer (`/warnings`, dismiss and keep) is specified in `specs/tui-warnings-viewer.md`.

## Ownership

- **The CLI** (`apps/orvlet-cli/packages/cli/src/tui-preferences/`) owns the preferences file: it
  reads and validates it before the TUI starts and writes it when a preference command changes it.
  It is the only writer.
- **The TUI** owns the in-memory preferences for the running screen (layout and input state only,
  per `apps/orvlet-cli/AGENTS.md`). It never touches the file system; a preference command returns
  the new preferences in its result and the TUI applies them.
- The runtime keeps owning mode, model, sessions, permissions and usage. The status line only shows
  what the TUI already receives (mode, model, effort, context usage, the `model_complete` cost, the
  Git branch the CLI resolved at startup).

## Terminal startup isolation

The full-screen TUI entrypoint enters the alternate screen before creating the native renderer.
OpenTUI 0.2.15 emits its capability queries inside native terminal setup, before its own alternate
screen sequence; terminals that do not understand a query can otherwise leave printable fragments
on the user's shell screen. The entrypoint keeps these probes inside the TUI's screen. Capability
detection remains enabled for every terminal, including Terminal.app; no terminal identity is
spoofed and no capability is assumed.

The renderer continues to own normal terminal restoration. If renderer construction fails, the
entrypoint restores the main screen before propagating the error. This introduces no preference,
persisted state, runtime owner or migration. Repeated alternate-screen entry must preserve the
original main-screen content and cursor. The PTY startup regression records the actual native
renderer bytes, checks that mode queries follow alternate-screen entry, and verifies restoration
through a terminal emulator for both a Terminal.app identity and an XTVERSION-capable terminal.

## Native renderer binding (Node 26.12 and later)

OpenTUI 0.2.15 binds its native renderer library through one of two backends: Node's built-in
`node:ffi` module, or `koffi` with `unsafe-pointer` (both regular dependencies of the package).
Unpatched, it picks `node:ffi` whenever that module loads. Node 24 has no `node:ffi`, so it uses
koffi. Node 26 ships an experimental `node:ffi` whose OpenTUI backend rejects the `usize` type the
renderer's symbols use, so the TUI exited at start with "Failed to initialize OpenTUI render
library: Node FFI backend does not support usize until (yet)", although the root `engines.node`
says `>=24.0.0`.

`patches/@mbears__opentui-core@0.2.15.patch` (a pnpm patch; MIT copyright and license kept) makes
OpenTUI try the koffi backend first on Node and use `node:ffi` only when koffi cannot load. Every
supported standalone Node therefore uses the same binding, verified on Node 26.12.0. The packaged
desktop agent runs in Electron's Node 24.14.0 and does not load the TUI. Bun is unchanged.
`apps/orvlet-cli/packages/tui/test/tui-native-binding.test.ts` loads the render library in the
running Node and runs `usize` symbols through a test renderer; it fails on Node 26 without the
patch. No preference, persisted state or runtime owner changes.

## The preferences file

`~/.orvlet/cli/tui.json` (the home of the machine running the CLI):

```json
{
  "version": 1,
  "statusLine": ["model", "effort", "context", "cost", "branch"],
  "terminalTitle": ["workspace", "model", "status"],
  "vimMode": false,
  "keymap": { "clearDraft": ["ctrl+k"], "toggleVim": ["alt+v"], "pasteImage": ["ctrl+v"] },
  "notifications": { "method": "auto", "when": "unfocused" },
  "syntaxTheme": "auto"
}
```

- Every key is optional; a missing file means the defaults. Defaults: `statusLine` `["model",
"effort"]` (today's composer row), `vimMode` false, the default keymap below, notifications
  `auto`/`unfocused`, `syntaxTheme` `auto`, `terminalTitle` `[]` (off).
- Validated at runtime (zod, `tui-preferences/file.ts`). A file that is not valid JSON or does not
  match is not used and never overwritten: the TUI starts with the defaults and the status bar says
  "~/.orvlet/cli/tui.json is invalid (…); using defaults." A preference command then refuses to
  write ("Fix or remove ~/.orvlet/cli/tui.json first.").
- Writes change only the key the command owns, keep every other key, and go through a temporary
  file with mode 0600 and a rename.

## Resume picker

- `/resume` with no argument opens the picker over the saved sessions (the existing session store,
  root sessions only): newest first, at most 100. Each row shows the title (or id), the short id, the
  directory, and "updated <time> · created <time>". Typing filters by title, id, directory and
  parent id (the typed text as a case-insensitive substring of any of them, like the other
  pickers). Enter resumes, Esc cancels.
- `/resume --all` lists sessions of every directory (default: the current directory only).
  `/resume --sort created` orders by creation time (default `updated`). The two can be combined.
  `/resume <sessionId>` resumes directly, as before.
- An empty list says "No saved sessions found for this directory." (or "No saved sessions found."
  with `--all`).
- `/resume --repo` lists the sessions of every folder of the current Git repository: the main checkout and
  its linked worktrees (row 2419). The repository of a folder is its shared Git folder
  (`git rev-parse --git-common-dir` through the hardened runner at `read`, five seconds, no network), so a
  worktree and its main checkout are one repository. Outside a repository it lists the current folder only
  ("No saved sessions found for this repository." when empty). It combines with `--sort`.
- With `--all` or `--repo` the picker groups sessions by repository (a folder outside any repository is its
  own group): the group holding the newest session comes first and the chosen sort orders each group. Rows
  of a repository show its name (`<id> | <repository> | <folder>`), and the name can be typed into the
  filter. At most 200 distinct folders are resolved per picker; `--repo` reads up to 500 sessions and
  shows at most 100.
- Code: `cli/src/session-repository.ts` (repository of a folder), `cli/src/tui-command-data.ts`
  (`listSessionsForTui`), `cli/src/command-center/selections.ts` (`--repo`, `groupByRepository`).
  Executed: `resume-picker-repository.row2419.test.ts` (4, real Git with a linked worktree) and
  `tui-preferences-file.test.ts` (8). Not run: a PTY session of the full-screen picker.

## Status line

### Items

`statusLine` lists the items in order: `model`, `effort`, `mode`, `context`, `cost`, `branch`, `pr`,
`changes`, `speed`. `/statusline <items...>` sets them. The last three Git items are row 1857 and
extend the startup-only `branch`:

- **`branch`** shows the checked-out branch, read again like the other Git items (below); the branch
  found at start is shown until the first read finishes. A detached HEAD shows nothing.
- **`changes`** (`3 files +42 -7`) is the working tree compared with the merge-base of `HEAD` and the
  branch's base: `origin/HEAD`, else `main`, else `master` (on the base branch itself, the uncommitted
  change). Untracked files are not counted; a clean checkout shows nothing. It uses the hardened Git of
  `specs/git-hardening.md` at `read`, no network, two seconds per command.
- **`pr`** (`PR #12 open, checks passing`, `PR #12 draft, checks pending`, `PR #12 merged`) is the pull
  request of the checked-out branch from the user's own GitHub CLI: `gh pr view --json
  number,state,isDraft,reviewDecision,statusCheckRollup`, one attempt, eight seconds, no retry, no
  prompt, in the workspace folder. A missing `gh`, no sign-in, no pull request, no network or Work
  offline (the child process cannot connect, `specs/offline-mode.md`) leaves the item out without a
  message. Orvlet adds no credential, token or request of its own, and `gh` is not run unless `pr` is in
  the list.
- **When it reads.** Once when the screen opens and once after each turn ends (a turn can commit,
  switch branch or open a pull request), and when the list of items changes. Never while a turn runs,
  never on a timer. A failed read clears the Git items; it is not an error.
- **Colours** follow the active theme, never fixed values: `pr` is the success colour when checks pass
  or the review is approved, danger when checks fail, changes are requested or the pull request is
  closed, warning while checks run or for a draft, the accent for a merged pull request and muted
  otherwise; `changes` uses the accent. The retro status bar maps success and accent to its accent
  colour and danger and warning to its warning colour. With colour off (`NO_COLOR`, `--no-color`) the
  text is plain.
- The CLI owns Git and `gh` (`tui-workspace-git.ts`, `resolveWorkspaceGitStatus`); the TUI only calls
  the loader it is given (`TuiOptions.loadGitStatus`, `useTuiGitStatus`). The status script's `branch`
  field stays the startup snapshot.

Verification: `apps/orvlet-cli/packages/tui/test/tui-git-status-line.row1857.test.tsx` (text, tones in
both themes, the rendered screen, when it reads, a failing loader),
`apps/orvlet-cli/packages/cli/test/tui-workspace-git-status.row1857.test.ts` (a real repository and a
fake `gh` on PATH: changes, base fallbacks, one `gh` call, every empty case, the command's wiring).

### User script

The CLI preference owner accepts an optional `statusLineScript` exact argv array
in `~/.orvlet/cli/tui.json`. It is absent or `null` by default. The interactive
command `/statusline script ["/absolute/path/to/node","/path with spaces/status.mjs"]`
explicitly saves and enables that local command; JSON preserves argument case,
spaces and empty arguments. `/statusline script` explains the current setting,
the local-code authority and input contract. `/statusline script off` disables
it; `/statusline default` restores the built-in default and disables the script.
The normal `/statusline <items...>` configuration remains available as fallback.
Invalid JSON, empty commands, NULs, excess arguments or oversized values refuse
without saving. Preference commands never dispatch a model turn, and headless
runs continue to refuse this TUI-only operation. Workspace files, skills and
model output do not provide or automatically enable status scripts.

The configured command runs with the user's local process authority, without
shell expansion, in the CLI's current workspace. The CLI adapter owns the child,
while the existing TUI preference controller owns only its display projection.
The child receives one versioned JSON object on stdin containing workspace path,
model, effort, mode, busy/approval counts, context usage, session cost and branch.
No prompt, conversation, tool output, task title or credential is included.
Only PATH, HOME, LANG, LC_ALL, LC_CTYPE, TERM, TMPDIR, SHELL, USER and LOGNAME
are inherited; provider keys and Orvlet runtime credentials are not forwarded.
This is a trusted local command, not a sandbox: it can read files and perform
other actions permitted to the user. The branch field is the existing startup
Git-branch snapshot, not a new Git polling owner.

The version-1 stdin contract is a single JSON line, for example:

```json
{
  "version": 1,
  "workspaceDirectory": "/work/project",
  "model": "local/model",
  "effort": "medium",
  "mode": "build",
  "busy": false,
  "approvalsWaiting": 0,
  "contextUsed": 1200,
  "contextWindow": 32000,
  "sessionCost": 0.01,
  "branch": "main"
}
```

Unknown numeric metadata is omitted. Text fields are bounded before encoding;
the whole input is limited to 16 KiB. The script configuration accepts at most
32 argv entries, each at most 4,096 characters, with a 16 KiB total JSON bound.

There is no polling loop. Changed metadata is debounced; one subprocess runs at
a time and superseded requests are cancelled. Runs have a one-second deadline,
8 KiB stdout and 2 KiB stderr limits, and bounded stdin. The parent-death watchdog
owns the process group. Cancellation, timeout, excessive output, disabling the
preference, unmount and CLI shutdown terminate the owned group, including its
ordinary descendants. No TUI input/output stream is inherited by the script.

The first stdout line is rendered as plain text, stripped of ANSI, terminal
controls and bidi overrides, then shortened to available display width. A
successful blank line is allowed. A failed run shows a short failure indicator
alongside the configured built-in status. It remains suspended until the user
explicitly reconfigures the command or restarts; there is no hidden retry loop.
Late output from a replaced command or session cannot replace the current line.
The script cannot cover the approval panel or become an approval decision.
Process-group cleanup covers ordinary descendants; a deliberately daemonized
process that creates a new session is outside that ownership boundary.

Qualified on 27 September 2026:

- CLI focused suites: 19/19 pass across `tui-status-script`,
  `tui-preferences-file` and `tui-terminal-title`. These include exact argv,
  preference roundtrip, no-secret metadata/environment projection, timeout and
  stdout/stderr floods, supersession, abort/dispose and actual parent SIGKILL
  with ordinary descendant cleanup.
- TUI focused suites: 19/19 pass across `tui-status-script`, `tui-preferences`,
  `tui-app-preferences` and `tui-terminal-title`. These include disabled behavior,
  width, blank output, unavailable/throwing runner fallback, failure suspension,
  explicit retry, stale replies, session-projection changes and unmount.
- `node --import tsx scripts/verify-tui-status-script.mjs` passed all five groups
  with the built provider-free CLI in real POSIX pseudo-terminals. Receipt
  `orvlet-cli-test-LA0avw/receipt.json` retains raw terminal output and parsed
  screen captures for explicit configuration, actual restart, disable,
  timeout/suspended fallback and default reset.
- Contracts/TUI/CLI builds and scoped CLI typecheck passed. Scoped default
  Oxlint correctness checks covered all 18 owned code/test files with no
  warnings or errors; root policy excludes the CLI subtree, so this additional
  scoped pass explicitly includes it.

The PTY acceptance uses the installed xterm.js parser, not a desktop terminal
window. No desktop notification delivery or signed/package-release claim is
made by these status-script receipts.

- `statusLine` is an ordered list of items drawn in the composer's status row, separated by `|`:
  `model` (model and provider), `effort` (reasoning effort, `-` when none), `mode` (Ask before
  changes / Edit / Plan / Full access), `context` (context used and percentage of the window, when
  known), `cost` (cost of this TUI session's model requests since it opened or resumed, with
  `formatCostUsd`: `—` when no request had a price, `≥ $x` when some requests had none), `branch`
  (the Git branch at startup), `speed` (a throughput gauge: the generation speed of the main
  session's latest model request, `42.1 tok/s`, followed by a sparkline of the latest 8 requests'
  speeds scaled to the fastest of them, e.g. `▂▄▆█▇`; the speed is the measured output tokens after
  the first over the time from the first streamed delta to the end, the same number as the desktop
  turn footer (`specs/provider-neutral-models.md`, "Turn performance"); requests without that
  measurement are skipped, and nothing is shown before the first measured request). Unknown or
  duplicated items are refused by validation. An empty list hides the row's content.
- Items that do not fit are truncated from the end, then dropped, never wrapped.
- `/statusline` shows the current items and the choices; `/statusline model mode context cost
branch` sets them; `/statusline default` restores the default. The change is saved.

## Terminal title

- `terminalTitle` is an ordered, unique list of `workspace` (directory basename only), `model`
  (the selected model label), and `status` (`Ready`, `Working`, or `Approval needed`). An empty
  list disables title changes and is the default. Conversation text, prompt drafts, session titles,
  error details, and full workspace paths never contribute to the title.
- `/title` opens a searchable picker with off, individual fields, workspace plus status, and all
  fields. `/title <items...>` saves any valid ordering; `/title off` and `/title default` save an
  empty list. Unknown and repeated fields are refused. These commands are TUI-only.
- The TUI derives the selected labels from the state it already receives and passes them to a CLI
  callback. The CLI owns terminal output and title restoration. It removes C0/C1 controls and
  Unicode format characters, collapses whitespace, and limits the entire title to 160 Unicode
  code points before emitting `OSC 2 ; title ST`. Titles begin with `Orvlet`.
- Before its first title write the CLI saves the existing window title with `CSI 22 ; 2 t`.
  Disabling the feature, unmounting the TUI, normal exit, or handled shutdown restores that title
  once with `CSI 23 ; 2 t`. Re-enabling saves the then-current title again. It never queries the
  previous title, reads a terminal reply, or substitutes a guessed title. An uncatchable kill or
  a terminal disconnect cannot guarantee restoration.
- Emission requires a TTY and a known title-stack terminal: iTerm2 (`TERM_PROGRAM=iTerm.app`),
  kitty (`TERM_PROGRAM=kitty` or `TERM=xterm-kitty`), or xterm (`XTERM_VERSION=XTerm(number)`).
  Dumb terminals, redirected output, tmux/screen, and unidentified terminals emit no title bytes;
  the preference remains saved. `/title` and its save response explicitly report whether the current
  terminal supports title restoration. The picker also explains the compatibility limit. A generic
  `TERM=xterm-256color` alone is insufficient evidence of title-stack support. WezTerm, Ghostty,
  Apple Terminal, and the VS Code terminal are not currently qualified. Terminal settings can
  independently disable title operations, so successful byte emission does not prove display.
- The save/restore sequences follow the [xterm control sequence reference](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html)
  and [iTerm2 feature specification](https://iterm2.com/feature-reporting/); kitty implements the
  same title stack in its [window implementation](https://github.com/kovidgoyal/kitty/blob/master/kitty/window.py).

## Keymap and Vim mode

- `keymap` maps an action to one or more key specs. A key spec is modifiers joined with `+` and a
  key: modifiers `ctrl`, `alt` (`meta` is an alias), `shift`; keys `a`–`z`, `0`–`9`, `enter`,
  `tab`, `escape`, `space`, `backspace`, `up`, `down`, `left`, `right`, `home`, `end`, `pageup`,
  `pagedown`, `f1`–`f12`. Spec text is case-insensitive.
- Actions and defaults: `submit` `enter`; `newline` `shift+enter`; `clearDraft` `ctrl+u`;
  `copySelection` `ctrl+y`; `pasteImage` `ctrl+v`, `alt+v`; `switchMode` `shift+tab`;
  `toggleVim` (unbound); `searchTranscript` `ctrl+f`; `recentModels` `alt+m` (specs/tui-v537-cli-refresh.md);
  `suspend` `ctrl+z` and `editExternally` `ctrl+g` (specs/tui-v537-cli-refresh.md). `enter` means both the Return and the line-feed key, as before. An action
  given in the file replaces that action's defaults; other actions keep theirs. The `toggleVim`
  key changes Vim mode for the running session only; `/vim` saves it.
- `ctrl+c` (clear, then exit) and `escape` (interrupt) are reserved and cannot be bound. A key bound
  to two actions is a conflict. Reserved keys, conflicts and unknown actions make the keymap invalid:
  the defaults are used for the whole keymap and the status bar names the problem ("Keymap
  conflict: ctrl+u is bound to clearDraft and submit; using the default keys.").
- **Vim mode** (`vimMode: true`, `/vim on|off`, or the `toggleVim` key) gives the input an insert and
  a normal mode. The input starts in insert mode; `escape` in insert mode enters normal mode (it no
  longer interrupts output while the input is in insert mode with Vim on; `escape` in normal mode
  interrupts as before). The mode is shown in the input title ("Input · NORMAL").
  Normal mode keys: `h` `l` `0` `$` `^` `w` `b` `e` motions, `%` jumps to the matching bracket (`()` `[]` `{}`; from the first bracket at or after the cursor on the line; `d%` and `c%` delete or change through it; no match leaves the cursor), `j`/`k` line down/up (in a one-line
  draft they recall input history like the arrow keys), `i` `a` `I` `A` `o` `O` enter insert mode,
  `x` delete a character, `dd` clear the line, `dw` `d$` `D` delete, `cc` `cw` `C` change, `u` undo
  a change, `Ctrl+R` redo, `p` paste the last deleted text, `enter` submits. A count prefix
  (`3w`, `2dd`) repeats. Other printable keys do nothing in normal mode. Slash, mention and model
  suggestion navigation, approvals and selections keep their own keys and are unaffected.
- **Replace, repeat, search and history** (Codex rust-v0.149.0 to v0.154.0 parity):
  - `r<char>` replaces the character under the cursor (`3rx` the next three; nothing happens when
    the line is shorter). `R` enters replace mode ("Input · REPLACE"): typed characters overwrite,
    past the end of the line they are appended, `Backspace` restores what was overwritten, `escape`
    returns to normal mode.
  - `.` repeats the last change: a normal-mode change (`x`, `dw`, `dd`, `D`, `p`, `r<char>`) or an
    insert/replace session together with the text typed in it (printable keys and `Backspace`),
    for example `cw` + `new` + `escape`. A count repeats it that many times. The repetition is one
    undo step.
  - `/` and `?` start a search forward or backward ("Input · /pattern" while typing). `enter`
    moves to the next match of the plain, case-sensitive text (no regular expressions), wrapping
    around the draft; `enter` on an empty pattern reuses the last one; `Backspace` on an empty
    pattern or `escape` cancels. `n` repeats the search in the same direction, `N` in the other. A
    miss leaves the cursor and says "Pattern not found: <pattern>".
  - Undo is multi-level: `u` steps back through up to 100 changes (normal-mode changes, and each
    insert or replace session as one step when it changed the draft), `Ctrl+R` redoes, and a new
    change clears the redo history. At either end the status says "Already at the oldest change."
    or "Already at the newest change.". The history belongs to the running input only; it is not
    saved and is cleared when Vim mode is turned off.
- **Text objects** (ledger row 1942, Codex rust-v0.135.0 to v0.154.0): after `d` or `c`, `i` or `a` plus an object
  edits it: `iw` `aw` (word), `iW` `aW` (non-blank run), `i"` `a"` `i'` `a'` ``i` `` ``a` `` (the quoted text on the
  cursor's line, the first quote pair at or after the cursor), `i(` `a(` `ib` `ab`, `i[` `a[`, `i{` `a{` `iB` `aB`,
  `i<` `a<` (the innermost enclosing pair, nested pairs balanced; the cursor may sit on the bracket). `a` objects
  also take the trailing (else leading) blanks. The deleted text goes to the register, `c` enters insert mode,
  `.` repeats the whole change, and `u` undoes it as one step. An object that does not exist leaves the draft
  unchanged. Together with `cw`, `c$`, `cc`, `R`, `/` `?` `n` `N`, `u` / `Ctrl+R` and `.` above, this is the fuller
  composer editing of the row; `app-vim-text.ts` (`textObjectRange`) and `app-vim.ts` hold it.
- The Vim editing logic is a pure state machine over the draft text and cursor offset
  (`app-vim.ts`); the TUI applies its result to the prompt editor.

## Notifications

- When a turn finishes or a tool approval (or question) starts waiting, the TUI writes a terminal
  notification: `osc9` (`ESC ] 9 ; text BEL`, iTerm2, WezTerm, Ghostty, kitty), `osc777`
  (`ESC ] 777 ; notify ; Orvlet ; text BEL`, foot, rxvt-unicode, some VTE terminals) or `bell`
  (`BEL`), or posts a native macOS notification (`macos`). `auto` picks `osc9` when `TERM_PROGRAM`
  is `iTerm.app`, `WezTerm` or `ghostty`, or `TERM` contains `kitty` or `ghostty`; `osc777` when
  `TERM` starts with `foot` or `rxvt`; `macos` when `TERM_PROGRAM` is `Apple_Terminal` and the CLI
  can post macOS notifications (below); otherwise `bell`. Inside tmux or screen (`TMUX`/`STY` set)
  or an SSH login (`SSH_CONNECTION`/`SSH_TTY` set) `auto` uses `bell`, because the banner would
  appear on the machine running the CLI, not in front of the user. `off` writes nothing.
- `macos`: Apple Terminal, the default macOS terminal, understands neither OSC 9 nor OSC 777, so a
  terminal escape can at most ring its bell. The CLI therefore posts the banner itself: it runs
  `/usr/bin/osascript -e 'display notification "<text>" with title "Orvlet"'` with an argument
  vector (no shell), stdio ignored, killed after 10 s, never awaited by the screen
  (`apps/orvlet-cli/packages/cli/src/tui-macos-notification.ts`). The CLI offers this only when it
  runs on macOS (`process.platform` is `darwin`). If the poster is not available (another
  platform), or `osascript` cannot start, exits non-zero or times out, the TUI writes `BEL`
  instead, so the user still gets the terminal's bell. macOS shows
  these banners under Script Editor's notification setting (System Settings > Notifications >
  Script Editor); if the user has turned that off, macOS shows nothing and `osascript` still exits
  0, so Orvlet cannot detect it. Clicking the banner opens Script Editor, not the terminal; that is
  macOS behaviour for `display notification`. Nothing is sent over the network.
- The text is fixed and never contains conversation content: "Orvlet: the turn finished." or
  "Orvlet: approval needed." Control characters are never written inside the text. The `macos`
  banner has the title "Orvlet" and the same text; quotes and backslashes are escaped for
  AppleScript, although the fixed texts contain none.
- `when: "unfocused"` (default) notifies only while the terminal reports that it lost focus
  (focus reporting, the renderer's `blur`/`focus` events). A terminal that never reports focus is
  treated as focused, so it gets no notifications unless `when` is `always`.
- "The turn finished" is sent when a submitted turn's result arrives (a command's result included);
  a turn the user interrupted and a turn that failed send nothing. Failure includes a rejected
  submission and a resolved local-command result with `exitCode: 1`; displaying that result does
  not make it a successful completion. A queue of approvals notifies once, when the first one
  appears. Notification eligibility is derived from the existing submitted result and abort
  controller; it adds no session or permission state owner.
- `/notifications [auto|osc9|osc777|bell|macos|off]` shows or sets the method and saves it.

## Syntax-highlight theme

- `syntaxTheme` selects the Shiki theme for highlighted code in diffs: `auto` (today's
  `github-dark`/`github-light` by terminal theme) or one of `github-dark`, `github-light`,
  `github-dark-dimmed`, `one-dark-pro`, `one-light`, `dracula`, `nord`, `monokai`,
  `solarized-dark`, `solarized-light`, `vitesse-dark`, `vitesse-light`, `catppuccin-mocha`,
  `catppuccin-latte`, `min-dark`, `min-light`, `retro90`. The named themes are
  built-in palettes of `@orvlet/shared/native-syntax`, one for every name offered; `retro90` is
  Orvlet's own theme registration defined in the TUI package. Nothing is downloaded. The language
  comes from the file name or extension, by language id or alias (`ts`, `py`, `rs`).
- `/theme` opens a picker with those names (the current one marked); `/theme <name>` sets it
  directly. The change is saved and applies to both existing and newly drawn diffs immediately.
  The preferences controller owns the selection; the shared highlighter exposes a subscription to
  that selection so mounted diff views refresh without duplicating preference state. Each view
  discards a pending highlight result when its code or selected theme changes.
- The TUI's chrome (palette, frames, banner, status bar, spinner) is owned by the separate `look`
  preference: `retro` (default), `classic` (the previous terminal-following chrome) or `plain`
  (ASCII, terminal default colours). See `specs/tui-retro-look.md`. Under the default `retro`
  look, `auto` resolves the syntax theme to `retro90` in dark mode. For compatibility, explicitly
  selecting `retro90` under the `classic` look still dresses chrome in the retro palette and the
  framed BBS banner; deselecting it restores classic chrome immediately.

## Typing while the TUI starts

(Codex rust-v0.148.0 parity.) The startup screen is drawn before the runtime is ready
(`loadStartupOptions`). While it is shown:

- Printable keys go into a startup draft (at most 20,000 characters) shown under "Starting…" with
  a cursor. A bracketed paste is not taken during startup; paste after the prompt editor appears. `Backspace` deletes the last character, `Ctrl+U` clears the
  draft, `Shift+Enter` (or a line-feed key) adds a new line. `Ctrl+C` still exits with 130.
- `Enter` on a non-empty draft queues it: the screen says "Queued: sends when Orvlet is ready.
  Backspace edits it." Further printable keys are ignored while it is queued; `Backspace` unqueues
  it and edits it again.
- The draft is owned by the renderer lifecycle (`tui.tsx`) until the app mounts; then it is handed
  to the app once as `initialDraft` (and `submitInitialDraft` when it was queued) and the startup
  draft is dropped. The app puts it in the prompt editor with the cursor at the end, and a queued
  draft is submitted exactly once through the normal submit path, so slash commands, model setup
  checks and approvals behave as if it had been typed after startup.
- Before mounting the app, the renderer lifecycle unmounts the startup React container through
  the public root API. Startup keyboard subscriptions must stop before app input begins, so the
  startup Ctrl+C exit handler cannot consume keys after the handoff. In the app, Ctrl+C first
  clears a draft; with an empty draft it shows the exit prompt and a second press within the
  existing confirmation window exits with 0. Closing during startup still exits with 130.
- When the sidebar is hidden automatically by terminal width or explicitly by the user, the
  empty-draft exit confirmation is also visible beside the composer and wraps to its available
  width. This projects the existing keyboard-owned confirmation status; it does not open the
  sidebar, add a timer or change the confirmation window. Typing a draft hides this composer
  confirmation, and the normal keyboard handler resets the exit guard.
  For both initial and reloaded CLI processes, the real PTY notification fixture clears the draft
  through the ordinary Ctrl-U action, sends
  the first Ctrl-C, observes the fresh empty-composer confirmation, then confirms within the
  existing window. It retains the original 12-second exit deadline and cold preference-reload
  checks; final response text alone does not establish the exit-confirmation state.
- If startup fails, the draft is discarded with the startup screen; nothing is written anywhere.
- Other keys (arrows, Tab, function keys) are ignored during startup.

## Transcript search, copy on select and paste

(Codex rust-v0.156.0 parity.) The TUI runs full screen with mouse reporting on.

- **Search.** The `searchTranscript` key (default `ctrl+f`, rebindable in the keymap) opens a
  "Search transcript" bar above the composer. While it is open every key goes to it: printable keys
  and `Backspace` edit the query, `Ctrl+U` clears it, `Enter` or `Up` moves to the next older
  match, `Shift+Enter` or `Down` to the next newer one (both wrap), `escape` closes it and leaves
  the draft untouched. Matching is a case-insensitive substring over each transcript row's text,
  its text and thought parts and its tool names and titles (not tool output). A new query starts at
  the newest match. The bar shows "k of n" (counted from the newest), "No matches" or "Type to
  search the transcript". The current match's row is drawn on the highlight background and
  scrolled into view (`scrollChildIntoView`). The search state belongs to the TUI only; it is not
  saved and does not change the conversation.
- **Copy on select.** Releasing the mouse after selecting transcript text copies it (the existing
  `copySelection` path: OSC 52 plus `pbcopy`/`wl-copy`/`xclip`/`xsel`), clears the selection and
  says "Copied selected text to clipboard."; `ctrl+y` still copies too. A release without a selection copies nothing.
- **Right-click paste.** A right-button press anywhere in the main view reads the clipboard text
  (`pbpaste` on macOS; `wl-paste`, `xclip` or `xsel` on Linux; argument arrays, a two-second
  deadline and a 1 MiB limit, `clipboard-text-reader.ts`) and inserts it at the prompt editor's
  cursor ("Pasted N characters."). An empty clipboard says "The clipboard has no text."; a failure
  says "Could not paste: …". The clipboard is read only on that click, never polled. Nothing is
  pasted in a read-only subagent view. Terminals that keep the right button for their own menu
  never send the click, and then nothing happens.
- **Real PTY verification (row 1405).** `tests/tui-transcript-search-copy-paste-pty.row1405.test.ts` runs the built CLI bundle under `node-pty` with a headless terminal emulator and a scripted loopback model: Ctrl+F opens the search and finds the single matching transcript row, native SGR mouse press/drag/release over an answer row copies the selection on release through the OSC 52 sequence and the native clipboard command, and a native SGR right click reads the clipboard once and inserts the text at the prompt. The native `pbcopy`/`pbpaste` commands are fixture shims on the child's PATH (files backing them), so the owner's real pasteboard is never read or overwritten.
- **Text-paste admission.** The existing text-paste hook owns only the current pending request;
  the prompt editor and CLI clipboard reader retain their existing responsibilities. A click admits
  the live editor, its ref and the current reader. There is at most one pending read for that owner.
  An editor/ref/reader replacement observed at a committed render or a new click invalidates the old
  request; the replacement may start its own read immediately. Completion, empty results and errors
  from an obsolete request cannot insert text, update the draft, focus an editor or replace status.
  Unmount invalidates admission, and an old request's cleanup cannot release a newer pending read.
  Without a live editor no clipboard read starts. A current result still inserts at that editor's
  cursor, uses its resulting plain text for the draft, focuses it and reports the character count;
  current empty/error/unavailable statuses keep their existing meaning. These guards add no clipboard
  polling, image-paste behavior, runtime/session state or permission changes.

## Large paste placeholders

Row 1912. When one edit of the prompt editor (a bracketed terminal paste or right-click paste) inserts
1,000 or more characters, the draft shows a compact placeholder in place of that text, for example
`[Pasted text #1: 2,400 chars, 401 lines]`, and the full text goes to the model when the message is sent.
Each large paste gets its own number, so several pastes in one draft stay distinct; typing, history
recall of a short prompt and small pastes are untouched. Only placeholders the editor issued are
expanded (a typed lookalike stays literal), the text is substituted verbatim (`$` sequences included), and
emptying the draft forgets all of them. The cursor moves to the end of the draft after a paste.
Code: `app-paste-placeholders.ts`, wired in `app-composer-bindings.ts` (`setDraftValue` collapses,
`resolveSubmittedText` expands). Tests: `apps/orvlet-cli/packages/tui/test/tui-large-paste.row1912.test.tsx`
(the pure rules and a real pasted block in the rendered prompt).

## Multi-line paste

Row 2672. A multi-line paste (bracketed or right-click) lands in the draft as one edit, newlines kept, and
Enter sends the whole draft as ONE message; the paste itself never sends. Larger pastes collapse to a
placeholder first (see above) and expand to the same single message. No separate paste mode is needed.
Tests: `apps/orvlet-cli/packages/tui/test/tui-paste-one-message.row2672.test.tsx` (rendered prompt, a
5-line paste). Executed with the in-process terminal test renderer; not run in a real terminal emulator.

## Diagrams, math and links

(Codex rust-v0.150.0 and v0.156.0 to v0.159.0 parity.) Assistant Markdown in the transcript
(`MarkdownText`) passes through `prepareTerminalMarkdown` (`app-markdown-extensions.ts`, pure)
before OpenTUI's Markdown renderer. When offline graphics are disabled or unavailable, the fallback path is:

- **Mermaid.** A closed ` ```mermaid ` fence is replaced by "Diagram (Mermaid, drawn as
  text):" and a text block. `graph`/`flowchart` (`TD`, `TB`, `BT`, `LR`, `RL`; node shapes `[ ]`,
  `( )`, `(( ))`, `{ }`, `[[ ]]`, `([ ])`, `[( )]`, `{{ }}`, `> ]`; edges `-->`, `---`, `-.->`,
  `==>`, `--o`, `--x`, `<-->` with `|label|` or `-- label -->`; chains and `&`) is drawn as
  stacked boxes joined by arrows when it is one unbranched chain (on one line for `LR`/`RL` when
  it fits in 100 columns), otherwise as one `[From] ──label──▶ [To]` line per edge (dashed edges
  `╌╌▶`). `subgraph`, `style`, `classDef` and `click` lines are ignored. `sequenceDiagram` is drawn
  as one `Alice ──▶ Bob: text` line per message, with notes and indented `loop`/`alt`/`opt`
  blocks. `classDiagram`, `erDiagram` and `stateDiagram` are rendered as labeled declarations and
  relationships; `pie`, `gantt`, `journey`, `timeline`, `gitGraph` and `xychart-beta` as their
  labeled values, events, tasks or operations. These are semantic text presentations, not scaled
  chart or graph geometry; only the flowchart renderer draws connectors. An unknown diagram kind
  or unrecognized source shows "Mermaid <kind>: not drawn in the terminal. Source:" and the source
  verbatim. Labels are cut at 60 characters. The semantic fallback executes no diagram source and uses no browser renderer.
- **Display math.** `$$…$$` (on one line or as a block) and `\[…\]` become a text block with
  Unicode symbols and a bounded multi-line layout for fractions, square roots and common matrix
  environments. Other supported expressions use Unicode Greek letters, common operators and
  arrows, super- and subscripts where Unicode characters exist (otherwise `^(…)`), and `\text{…}`
  content. Unknown commands, malformed environments and expressions beyond terminal limits remain
  visible as source with a notice. This is a monospaced text approximation; there is no math image
  renderer, font shaping or graphical typesetting in the terminal. Inline `$…$` is left as written
  (it is too often a currency amount).
- **Checkboxes.** Task-list items `- [ ]` and `- [x]` show `☐` and `☑`.
- **Links.** Bare `http(s)://` URLs outside code spans become autolinks (`<https://…>`); Markdown
  links and autolinks are left as written. OpenTUI's Markdown renderer gives the URL cells of a
  link (the label is shown underlined, followed by its URL) a link id, and its native renderer
  writes those cells as OSC 8 hyperlinks (`ESC ] 8 ; id=… ; url ST`) when the terminal reports
  hyperlink support, and as plain text otherwise, so they are clickable in iTerm2, kitty, WezTerm,
  Ghostty and other OSC 8 terminals. Depending on the renderer path, labels may also carry the
  same hyperlink. "Reports hyperlink support" is OpenTUI's native capability detection, measured
  in a PTY with the production TUI and the packaged CLI: an XTVERSION reply naming kitty, Ghostty, WezTerm or iTerm2, or a
  `COLORTERM` of `truecolor`/`24bit` (Terminal.app 2.15 on macOS 27 sets `truecolor` and sends no
  XTVERSION reply) enables OSC 8. `TERM_PROGRAM` alone does not enable it, and neither does an
  `xterm.js`/`XTerm` XTVERSION reply without truecolor.
  Only absolute HTTP(S)
  destinations of at most 2,048 characters, without credentials, whitespace, controls or backslashes,
  are admitted. A parsed block containing an unsafe link (including images and references) is shown
  as plain Markdown source without any hyperlinks; other blocks keep their formatting.
  Link admission has two layers. The parsed-token check above replaces an unsafe block with its
  source; a final gate wraps the Markdown renderable's link detector, drops every link whose
  destination is not a safe absolute HTTP(S) URL and unwraps autolink `<...>` delimiters, so
  whichever path draws a block (including OpenTUI rebuilding a block with its default renderer after
  a style change) a terminal never receives a credential-bearing or delimiter-wrapped OSC 8
  destination. `MarkdownText` memoizes its `SyntaxStyle` per theme: a new style object each render
  makes OpenTUI rebuild every custom block with its default renderer.
- An unterminated fence or math block (a response still streaming) is shown as written until it
  closes; other code fences are never changed.
- The presentation owns no persisted state. Limited-capability modes use the same text preparation. Terminal
  control characters except tab/newline/carriage return become visible `[U+XXXX]` text; transcript
  storage is unchanged. Presentation is capped at 262,144 UTF-8 source bytes with a truncation notice.
  Mermaid conversion is limited to 16,384 characters, 500 lines and 512 edges. Math conversion is
  limited to 8,192 characters and 32 nested groups. Unsupported commands or excessive nesting
  preserve math source with a notice. These are readable terminal approximations, not graphical
  Mermaid or typeset LaTeX parity. This semantic fallback never executes source or performs network requests.

### Offline graphical blocks

Closed Mermaid and display-math blocks use Orvlet's native-syntax SVG and MathML
renderers in an isolated, installed Chromium browser. The terminal build must
work with the declared dependencies alone. It includes a local stylesheet for
layout and uses system math fonts. The manifest and raster cache share the
same renderer version. The build checks redistribution notices for any external
packages that contribute bytes and rejects missing notices. Session history,
search, permissions, model browser tools and approvals retain their existing
owners. The original block source remains selectable next to each graphic.
Streaming blocks remain source until their closing delimiter arrives. Unsafe-link admission runs
before graphical admission. Other Markdown and inline math retain the existing path.

The existing CLI preferences file accepts optional `markdownGraphics: { mode: "auto" | "off",
browserExecutable?: "<absolute executable path>" }`. Default `auto` lazily attempts graphics only
for completed blocks in an interactive TUI. `off`, missing browser, unsupported platform, refused
OS sandbox, invalid assets or rendering failure keeps the existing text fallback. This setting
never enables model browser tools. No browser, font or asset is downloaded at runtime. An explicit
executable must be absolute, contain no NUL and refer to an installed executable.

The TUI owns one disposable projection/cache through a public raster port. The CLI adapter owns
one renderer-only browser and private profile, launched through the shared command sandbox with
network off and Chromium sandbox enabled. It uses the existing Playwright driver/SEA packaging,
never a desktop service, existing user profile, TCP debugging server or model browser session.
All HTML, JS, CSS, bundled fonts and notices are local manifest-hashed assets exposed by the public TUI
asset-manifest entry. Only that fixed origin is routed from verified bytes; all other routes,
service workers, popups, downloads and permissions are denied. CSP denies user scripts and network.
Mermaid source policy directives and interactive content are rejected; strict site policy and
SVG admission reject scripts, handlers, external references and foreign objects.
Display math accepts bounded input and renders supported TeX as MathML.
Source is passed as data and never interpolated into executable code. Failure
does not retry without the OS sandbox.
SVG namespace declarations are identities, not fetched resources: admission permits only the
canonical SVG and XLink namespace declarations. CSS `url(...)` and href references must be exact
local fragments, including balanced single/double quotes and surrounding whitespace. Malformed,
escaped or external references, CSS imports and XML base overrides remain refused.

A finished layout survives small width changes. When the block's width differs by at most three
cells from the width the layout was requested for (a scrollbar appearing, a one-cell layout shift),
the same raster is redrawn at the new width; before this a one-cell shift discarded the layout,
collapsed the block, flipped the width again and relaunched the renderer in a loop. A larger
resize requests a new layout.

macOS: the shared command sandbox wraps the browser in a Seatbelt profile, and Chromium aborts
(SIGABRT) at startup inside it, with or without its own sandbox; Seatbelt cannot be nested. On macOS
the adapter therefore always falls back to the text drawing today. Making the graphical path
usable there needs an owner decision on the sandbox design (for example a Chromium-compatible
profile) and is not changed here. The terminal projection is a supersampled intensity ramp
(`:;IJj...`), not an image protocol; readable diagram labels need a terminal image protocol and a
named-terminal review by the owner.

The port admits at most 32 KiB UTF-8 source per block, 256 KiB per Markdown preview, eight pending
blocks, one active render, one megapixel, four MiB encoded PNG and a 16 MiB/32-entry cache. Launch
is bounded to ten seconds and each render to five seconds. A source/width/theme change advances
its epoch and aborts older work; destroy cancels its request. Results must match request/epoch,
fixed width of eight pixels per requested cell, bounded height and exact RGBA size before cache/draw. Aborted layout closes the owned
browser before any replacement can start; failed cleanup disables graphics for that adapter.
The adapter retains the underlying launch settlement after its presentation deadline. Disposal
must wait for a late launched browser and its owned close, or reject at its bounded cleanup
deadline; a timeout never acknowledges successful cleanup. A failed or timed-out owned close
remains part of the adapter's shared disposal barrier, including repeated disposal calls. A launch
that rejects before producing a browser owns no browser and can dispose normally. Late settlement
still closes its browser even if a prior bounded disposal has already reported failure.

An unavailable or failed graphical port preserves the same Mermaid semantic drawing and Unicode
math preparation used when graphics are disabled. The existing public Markdown renderer presents
that fallback next to selectable original source; width refusal and presentation allocation failure
also keep this fallback. Presentation-provider teardown observes and contains a rejected cleanup
promise, while the CLI still awaits and reports the same effect owner's cleanup failure.
No user content or raster is logged or written to a diagnostic artifact by default.

The public OpenTUI framebuffer projects pixels into terminal cells. This does not establish
native image-protocol support or readable diagram labels at ordinary terminal widths. Acceptance
requires ordinary CLI and SEA asset checks, offline sandbox process cleanup, actual installed
browser layout/PNG encoding and a named-terminal visual review of math, branching diagrams,
resize/theme/stream transitions and source selection. Source tests and nonblank rasters alone do
not establish row 1400 graphical parity. The semantic text renderer remains the fallback.

## Inline image previews (Kitty graphics and Sixel)

Product rule: when the terminal is known to draw images, a transcript message that carries an image
(viewed, attached or generated) shows a small bounded preview under its text. Everywhere else, and
whenever anything is uncertain, the text placeholder `[image: <label>]` is the only output. The
placeholder is always written, so a preview is an addition and a copy of the transcript is the same.

State ownership: presentation only. `Message.images` (optional `{ label, dataUrl }[]`) is supplied by
the runtime/session owner; the TUI never stores or logs image bytes beyond the render call. The
capability decision is a pure function of the terminal environment, whether stdout is a TTY and an
optional answered query; it is never cached across a resize because previews are bounded in cells,
not pixels.

Producers (row 1764): a submitted user message carries its draft image attachments; a tool result
carries the images of its display payload (`node_repl_images` screenshots and Computer Use `cua`
media, each already bounded by its contract schema) on the message that holds the tool part. At
startup, before the renderer takes the terminal, `runTui` asks the terminal once with
`queryTerminalGraphics` (raw mode held only for the query, 150 ms); the answer is handed to the app
as `queriedTerminalGraphics` and wins over the environment guess in raw scrollback. A query failure
or timeout changes nothing.

Detection (`src/terminal-graphics.ts`), conservative, in order: not a TTY, `TERM=dumb`, or inside
tmux/screen (`TMUX`, `STY`, `TERM` starting `screen`/`tmux`, where passthrough is unreliable) means
`none`. Kitty graphics: `TERM=xterm-kitty`, `KITTY_WINDOW_ID`, or `TERM_PROGRAM` of `ghostty` or
`WezTerm`. Sixel: `TERM_PROGRAM=iTerm.app` or `mintty`, or `TERM` containing `foot`, `mlterm` or
`contour`. An optional query (`queryTerminalGraphics`, 150 ms default timeout, injected streams)
sends a Kitty query (`i=31`) followed by DA1; a Kitty OK reply selects Kitty, a DA1 reply listing
attribute 4 selects Sixel, no reply or timeout selects nothing new. No new environment variable.

Encoding, no dependencies: a small in-repo PNG decoder (8-bit, non-interlaced, grayscale, RGB,
palette, with alpha; input at most 5 MiB and 4096x4096) feeds a box-average downscale to at most
40 columns by 12 rows at an assumed 8x16 pixel cell, never upscaled. Kitty output is chunked raw RGB
(`f=24`, 4096-byte base64 chunks, `C=1`, `q=2`); Sixel output uses a fixed 64-colour palette with
run-length encoding and transparent background. Output above 256 KiB is dropped (placeholder).
JPEG, GIF, WebP, corrupt, interlaced or oversize images fall back to the placeholder.

Layout: the preview reserves its rows with newlines so the renderer's row count stays correct; it is
written only in raw scrollback (split-footer, main screen), where the terminal owns scrollback and
resize. The alternate-screen cell renderer owns the whole screen and diffs cells, so it never
receives image bytes and keeps the placeholder.

Acceptance scenarios: (1) on a Kitty-capable TTY a 2x2 PNG yields the exact Kitty sequence; (2) on a
Sixel terminal it yields the exact Sixel sequence; (3) unknown terminal, tmux, non-TTY, unsupported
format or oversize image yield only the placeholder; (4) `rawScrollbackBlock` prints the
placeholder and, when capabilities are supplied, the preview after it. Tests:
`apps/orvlet-cli/packages/tui/test/terminal-image-preview.row1764.test.ts`. Not exercised without a
real terminal: Kitty/Sixel drawing in a named emulator, cursor position after a Sixel, footer
alignment, the startup query wiring and tmux passthrough.

Executed (row 1764, 2026-11-02): the TUI suite passes 6/6, including the exact Kitty and
Sixel sequences for a 2x2 PNG, downscale/chunking, the unsupported-terminal/non-TTY/tmux/bad-PNG
fallbacks, query parsing/timeout and raw-scrollback output. No Kitty, WezTerm, Ghostty, foot or
mintty emulator is installed on this Mac (`/Applications` and `PATH` checked), and this lane may not
download one, so the named-emulator drawing, Sixel cursor/footer, startup `queryTerminalGraphics`
wiring and `Message.images` producer remain unrun.

## Commands only in the TUI

`/statusline`, `/title`, `/vim`, `/theme` and `/notifications` answer "This command is only available in the
terminal UI." in `orvlet -p` / `orvlet exec`.

## Verification

- `apps/orvlet-cli/packages/cli/test/tui-markdown-links-pty.test.ts`: the production TUI runs in a
  PTY, answers the renderer's XTVERSION query like an OSC 8 terminal and its raw bytes are parsed
  by xterm.js headless 5.5.0. Cells of a Markdown link and of a (wrapped) bare URL resolve to the
  exact HTTPS URL; a credential link has no hyperlink on any cell; a terminal without hyperlink
  support receives no OSC 8; Mermaid text drawing, display math and checkboxes are on the screen.
  A third test drives the real installed browser (skipped without one or without the built TUI)
  and checks one diagram and one formula are laid out once with no relaunch loop.
- `apps/orvlet-cli/packages/cli/test/tui-markdown-sea-pty-row1400.test.ts`: the packaged
  single-executable CLI (`dist/orvlet-<platform>-<arch>`, skipped until `node scripts/build-sea.mjs`
  has built it) runs in a 100x60 PTY with a disposable HOME, imports an Orvlet task bundle through
  the composer (`/import`), and its bytes are parsed by xterm.js headless 5.5.0: Mermaid text
  drawing, display math and both checkboxes are on screen; for an XTVERSION-identified OSC 8
  terminal and for a truecolor terminal without XTVERSION, Markdown-link and wrapped bare-URL cells
  resolve to the exact HTTPS URL and the credential link has no hyperlink; without either signal no
  OSC 8 is written; SIGTERM ends the CLI promptly and it leaves the alternate screen. The same
  binary was also run inside Terminal.app 2.15 on macOS 27 (row 1400 receipt): it drew the
  transcript and wrote OSC 8 for both safe links. That run does not show that Terminal.app opens
  OSC 8 links: no click was performed, and Terminal.app shows no visible hyperlink styling.
- `apps/orvlet-cli/packages/cli/test/tui-terminal-title.test.ts`: supported and unsupported stream
  detection, sanitized and bounded OSC output, save/update/off/re-enable/dispose sequences, and
  `runTuiCommand` restoration on normal return, renderer failure, SIGINT, SIGTERM and SIGHUP.
  The installed xterm.js 5.5.0 parser consumes the emitted bytes with its title-stack options
  enabled, and verifies that disabling and exiting restore a pre-existing title, including a title
  changed while the feature was off. This is a real parser running without a desktop window;
  it is not a claim that iTerm2, kitty or xterm was visually exercised on this machine.
- `apps/orvlet-cli/packages/tui/test/tui-terminal-title.test.ts`: ordered title fields, default off,
  workspace basename, fixed activity labels, and the rendered `TuiApp` callback changing on a
  submitted turn, selected model, `/title off`, and `/title status`. Draft text is excluded and
  unmount requests restoration. CLI preference tests also cover title validation, picker reachability,
  restart reads, current-terminal availability, and preservation of unrelated settings.

- `apps/orvlet-cli/packages/tui/test/tui-preferences.test.ts` (pure TUI logic): key spec parsing,
  keymap defaults, overrides, reserved keys, conflicts and fallback; the Vim state machine (motions,
  counts, operators, undo, paste, insert/normal switching); status line segments and truncation;
  session cost accumulation (deduplicated by event id, main session only, unpriced requests);
  the `speed` gauge (measured requests only, main session only, deduplicated, the sparkline scale);
  notification method resolution (auto per terminal, tmux, SSH, Apple Terminal with and without a
  macOS poster), the escape sequences, the focus rule and the turn/approval transitions; syntax
  theme resolution.
- `apps/orvlet-cli/packages/tui/test/tui-notifications-row1002.test.tsx`: the real `TuiApp` in the
  test renderer: completion and approval notifications follow focus reports, failed and interrupted
  turns stay quiet, `off` is silent, and `macos` calls the poster once (falling back to `BEL` when it
  reports failure or is absent). Frame waits use one 60 s monotonic deadline (not a pass count), so
  a starved Markdown worker on a loaded machine does not fail the test; the wait helper's own test
  (`test/support/frame-wait.test.ts`) uses a fake clock.
- `apps/orvlet-cli/packages/cli/test/tui-macos-notification.test.ts`: the `osascript` argument
  vector, escaping, the 10 s kill, failure reporting and the availability check, with an injected
  spawner (no banner is posted by tests).
- `apps/orvlet-cli/packages/tui/test/tui-app-preferences.test.ts`: the real `TuiApp` in OpenTUI's
  test renderer (no terminal): the configured status line drawn, Vim mode editing the prompt editor
  (`Esc`, `0dw`, `i`), a normal-mode Enter submitting, a bell sent when the turn finishes while the
  terminal reports blur and not while focused, a `/statusline` result applied (Vim mode off with
  it), a keymap override moving Clear draft from Ctrl-U to Ctrl-K, and a keymap conflict reported.
  The same renderer keeps `ShikiDiffView` mounted, changes from `github-dark` to `dracula` and back,
  and confirms the captured TypeScript keyword foreground follows each change. The CLI preference
  test checks `/theme` saves and returns the selected theme.

  Mounted response checks wait for the actual Markdown frame across asynchronous highlighter work.
  An idle renderer scheduler does not imply that the Markdown worker has finished. The preferences
  fixture retains its 400 nominal-frame allowance as one monotonic deadline at the test renderer's
  configured target frame rate, yields between bounded render passes and checks the original frame
  predicate after each pass. The deadline is not reset when rendering resumes. Vim input, exact
  responses, status changes and terminal-focus notification assertions retain their original checks.
- `apps/orvlet-cli/packages/cli/test/tui-preferences-file.test.ts`: reading defaults, invalid files
  kept untouched, writes that keep other keys, the preference commands (`/statusline`, `/vim`,
  `/theme`, `/notifications`) through the command center with an isolated home, and the refusal in
  headless runs; the resume picker selection (`--all`, `--sort created`, keywords and meta).
- `apps/orvlet-cli/packages/cli/test/tui-input-history.test.tsx`: prompts sent by three real
  `orvlet exec` runs are recorded in the session database; the TUI history hook (`useInputHistory`)
  reading it through the session store recalls them newest first, stops at the oldest, steps
  forward and restores the unsent draft; the arrow-key gate only recalls on an empty draft or while
  browsing history. The desktop composer's recall is covered by
  `packages/ui/test/composerPromptHistory.test.ts` (the real `PromptHistoryPlugin` in a Lexical
  editor: up, down, back to empty, typed text left alone).
- `apps/orvlet-cli/packages/tui/test/tui-image-paste-approval.test.ts`: the rendered `TuiApp`
  attaches the clipboard image on Ctrl+V as `[image #1]` and sends it with the prompt as an image
  attachment (the clipboard reader is the boundary), leaves the draft alone when the clipboard has
  no image, and shows each tool approval in the approval panel with Deny preselected: Up to Allow
  once and Enter allows, Enter on the default denies, Escape denies.
- `apps/orvlet-cli/packages/tui/test/tui-subagent-switcher.test.ts`: the sidebar lists running and
  (collapsed) finished subagents from the session's subagent directory; clicking one opens its
  transcript read-only, a live text delta from that subagent is appended, the finished one opens
  after expanding "Ended", and Escape returns to the main conversation.
- Not exercised: a real terminal emulator (its focus reports, whether it shows OSC 9/777
  notifications, and Escape-key timing on real keyboards). The test renderer covers syntax colors in
  a drawn diff; it does not prove how a particular terminal displays those colors.

## Current startup and clipboard qualification (2026-09-30)

Startup typeahead has a retained bounded draft and one submission after readiness. The current
startup/transcript/clipboard-reader suite passed eight tests. `scripts/verify-tui-startup-pty.py`
runs the production renderer with actual PTY stdin in disposable HOME/XDG/workspace, observes
the startup frame, types early, checks readiness before exactly one submission and verifies
rendered response/exit. Startup and submission callbacks are fixtures; full CLI bootstrap,
provider, task persistence and resume are separate gates. Teardown uses controlled SIGTERM.

Four injected production clipboard-writer tests qualify OSC52 encoding, macOS arguments,
Linux fallbacks, UTF-8 bounds, unavailable targets and empty no-op without user clipboard effects.
`apps/orvlet-cli/packages/cli/test/tui-transcript-mouse-clipboard-pty.test.ts` exercises the
production `runTui` renderer in a disposable PTY: it locates a known transcript row in the actual
ANSI frame, sends SGR selection and right-click events, checks the exact OSC52 payload, and
round-trips through the production clipboard reader/writer's macOS command path with temporary
`pbcopy`/`pbpaste` stand-ins. It verifies the pasted text in the prompt. The stand-ins keep
clipboard content inside the test's temporary directory; the host clipboard is not read or written.
This qualifies the renderer and CLI clipboard-helper path under PTY mouse input.
A named terminal emulator's mouse-routing/OSC52 behavior and the host pasteboard remain unqualified,
so row 1405 retains that external acceptance gate. See `docs/parity-v151-verification.md` for prior
scope and receipts.

`apps/orvlet-cli/packages/tui/test/clipboard-text-owner-row1405.test.tsx` mounts the actual text-paste
hook with deferred clipboard and editor ports. Its owner replacement, pending-read, current-status
and disposal cases qualify source admission only; they do not exercise the host pasteboard or a
named terminal emulator.
