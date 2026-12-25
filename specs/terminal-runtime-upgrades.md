# Terminal runtime upgrades

## Goal

Improve integrated terminal responsiveness, shell configurability, and close-safety without breaking Orvlet's local-first ownership boundaries, detached terminal host protocol, or existing `@xterm/xterm` 5.5.0 features:

1. **2 ms server-side PTY output coalescing** in the terminal host server so high-throughput streams (`cat`, `yes`, compiler logs, test floods) batch into bounded frames without adding perceptible typing latency or unbounded buffering.
2. **Configurable default interactive shell** (`terminalShellPreference`) so users can choose the system login shell (`default`), any detected installed shell (such as `/bin/zsh`, `/bin/bash`, `/opt/homebrew/bin/fish`, `/opt/homebrew/bin/nu`), or a validated custom absolute executable path without shell-string evaluation.
3. **Optional terminal close confirmation** (`confirmCloseRunningTerminal`) so closing a terminal tab or pane with an active foreground child process asks first by default across both side-pane and bottom-panel terminals, while cleanly honoring user opt-out.
4. **Bounded renderer evaluation** comparing `@xterm/xterm` 5.5.0 with T3 Code's shared-WASM `libghostty-vt` stack (`docs/architecture/libghostty-vt-evaluation.md`), documenting concrete trade-offs and a renderer-adapter seam without adding new dependencies.

## Ownership and boundaries

- **Single owners:**
  - `packages/services/src/terminal/terminalHost/terminalHostServer.ts` owns one `PtyOutputCoalescer` per detached PTY session (`packages/services/src/terminal/ptyOutputCoalescer.ts`).
  - `packages/services/src/terminal/interactiveShellResolver.ts` owns asynchronous shell detection, executable verification, and default-shell fallback. Pure syntax validation and schemas live in `packages/shared/src/terminalShellPreference.ts` (`@orvlet/shared/terminal-shell-preference`).
  - `packages/services/src/setting/settingService.ts` owns persisted `terminalShellPreference` and `confirmCloseRunningTerminal` values in `setting.json`, validated through `packages/shared/src/validationAppSettings.ts`.
  - `packages/ui/src/terminal/terminalCloseConfirmation.ts` owns the shared confirmation decision used by both side-pane tabs (`packages/ui/src/hooks/useAppPanels.ts`) and bottom-panel tabs (`packages/ui/src/Terminal.tsx`).
- **Scope and precedence:**
  - `terminalShellPreference` applies to ordinary interactive shells started via `ITerminalService.create()`.
  - Explicit program launches (`handoffId`, coding agents, task handoffs) and explicit named shell profiles (`shellProfileId`, `specs/terminal-workbench.md`) keep precedence over `terminalShellPreference`.
  - Remote Files shells (`RemoteFilesTerminal`) continue to report idle foreground processes and do not expose local host shell detection.
  - Legacy retired Windows key `integratedTerminalShell` (`specs/standalone-desktop.md`) remains unread and preserved untouched in stored settings.

## 1. 2 ms server-side PTY output coalescing

### Behavior and invariants

- **Parameters:** `flushDelayMs = 2`, `maxBufferedBytes = 64 * 1024` (64 KiB, measured in UTF-8 bytes via `Buffer.byteLength`).
- **Fixed-deadline batching (no starvation):** When the buffer transitions from empty to non-empty, a single 2 ms timer is scheduled (never reset on subsequent pushes). Bursts arriving within the 2 ms window coalesce into one flush; continuous slow trickles still flush at least every 2 ms so interactive typing echo stays imperceptible.
- **Bounded backpressure:** If appending an incoming chunk brings buffered UTF-8 bytes to or above `maxBufferedBytes`, the coalescer cancels the pending timer and flushes synchronously immediately. Between calls, pending buffered bytes remain strictly below `maxBufferedBytes`.
- **Order and encoding safety:**
  - Chunks are concatenated in exact arrival order with zero reordering or dropped bytes.
  - UTF-8 byte inputs (`pushBytes`) pass through a streaming `TextDecoder("utf-8", { ignoreBOM: true })` so multi-byte code points split across reads are never corrupted into replacement characters while the stream is open.
  - UTF-16 string inputs (`push`) hold an unpaired trailing high surrogate (`0xD800`–`0xDBFF`) across chunk boundaries when waiting on the timer so surrogate pairs split across `onData` callbacks recombine cleanly; an explicit `flushNow()` or `dispose()` releases any remaining code unit immediately.
- **Lifecycle boundaries in `terminalHostServer.ts`:**
  - `pty.onData(data)` feeds `session.coalescer.push(data)`.
  - The coalescer's `onFlush(chunk)` appends to `session.scrollback` and writes `{ t: "data", id, data: chunk }` to `session.attachedTo` and every connection in `session.observers`.
  - Before `attach` (exclusive or `observe: true`) snapshots `session.scrollback.join("")`, the server calls `session.coalescer.flushNow()` so buffered bytes appear in the replay snapshot once and are never duplicated as a follow-up live `data` event.
  - On `pty.onExit`, the server calls `session.coalescer.dispose()` (which flushes any remaining buffered output synchronously, clears the timer, and ignores subsequent pushes) before setting `session.exited` and sending `{ t: "exit", id, code }`. Thus `data` strictly precedes `exit` and no tail bytes are lost on fast exits.
  - On `endSession` and `shutdown`, `session.coalescer.dispose()` clears all pending timers so shutdown never leaves dangling timers behind.

## 2. Configurable interactive shell preference

### Setting contract

- Key: `terminalShellPreference?: TerminalShellPreference` in `AppSettings` and `AppSettingsPatch`.
- Accepted values:
  - `"default"` (or absent): resolve the user's system login shell (`$SHELL` when valid and executable, else `/bin/zsh`, `/bin/bash`, `/usr/bin/zsh`, `/usr/bin/bash`, `/bin/sh`).
  - A validated absolute POSIX executable path (`/...`, 1–500 characters).
- Validation rules (pure, shared between Host and UI):
  - Rejects relative paths, empty strings, NUL/control characters (`\x00`–`\x1f`, `\x7f`), whitespace on POSIX paths or in the leaf executable filename (prevents smuggling shell arguments like `/bin/zsh -c ...` or `cmd.exe /c ...`, while permitting standard Windows directory spaces such as `C:\Program Files\PowerShell\7\pwsh.exe` when the leaf filename has no whitespace and ends with a Windows executable extension `.exe`/`.cmd`/`.bat`/`.com`), shell metacharacters (`;`, `&`, `|`, `` ` ``, `$`, `<`, `>`, `(`, `)`, `{`, `}`, `'`, `"`, `*`, `?`, `!`, plus `\` on POSIX paths), and `..` path traversal segments. On Windows, executable checks also verify a `PATHEXT` executable extension (`.exe`, `.cmd`, `.bat`, `.com`) and deduplicate candidates case-insensitively.
  - On disk verification (Host, asynchronous `fs/promises` `stat` + `access(X_OK)`): target must resolve to a regular file (`stats.isFile()`, following symlinks such as Homebrew `/opt/homebrew/bin/fish`) with execute permission. Directories are rejected even though they carry `+x`.
  - Execution always uses `node-pty.spawn(shell, args, ...)` (`execve`/`posix_spawnp` argv array); arbitrary command strings are never evaluated via `/bin/sh -c`.
- Tolerance on read: an invalid stored value in `setting.json` falls back via `.catch(undefined)` without invalidating other settings (`specs/standalone-desktop.md`).

### Shell detection and fallback

- `detectInstalledShells` asynchronously checks well-known shell locations in parallel (`/bin/zsh`, `/usr/bin/zsh`, `/opt/homebrew/bin/zsh`, `/bin/bash`, `/usr/bin/bash`, `/opt/homebrew/bin/bash`, `/usr/local/bin/bash`, `/opt/homebrew/bin/fish`, `/usr/local/bin/fish`, `/usr/bin/fish`, `/opt/homebrew/bin/nu`, `/usr/local/bin/nu`, `/usr/bin/nu`, `/bin/sh`, plus a valid `$SHELL` if outside that list) and returns deduplicated installed shells with human-readable labels and whether each matches the system default.
- Exposed on `ITerminalService` via optional read-only methods `listAvailableShells?()` and `validateShellPath?({ path })` (also permitted under `taskWindowReadOnlyLease`).
- **Failure semantics:** When `terminalService.create()` encounters a saved `terminalShellPreference` that is invalid or no longer exists / is not executable on disk, it never blocks terminal creation: it falls back cleanly to the system default shell, logs a structured warning (`createServiceLogger("terminal")`, never logging secrets), and returns `shellNotice` on `TerminalCreateResult`, which `TerminalSession` renders as a one-line notice above the prompt.

## 3. Optional terminal close confirmation

### Setting contract

- Key: `confirmCloseRunningTerminal?: boolean` in `AppSettings` and `AppSettingsPatch`.
- Default: enabled (`confirmCloseRunningTerminal !== false`), preserving `specs/terminal-close-confirmation.md`.
- Persisted in `setting.json`; an invalid stored value falls back to `undefined` (enabled) without affecting other settings.

### Behavior across surfaces

- **Side-pane terminal tabs** (`useAppPanels.ts`): calls `confirmCloseRunningTerminal`. When `confirmCloseRunningTerminal === false`, closes immediately without querying `getForegroundProcess` or opening the confirmation dialog. When enabled, queries `foregroundProcess()` and opens `terminal-close-confirm-dialog` only when `busy === true`, naming the running program.
- **Bottom-panel terminal tabs** (`Terminal.tsx`):
  - Closing the last tab (`closeAction === "close-panel"`) only collapses the panel while keeping the PTY alive; it never prompts.
  - Closing a non-last tab (`closeAction === "close-session"`), which ends its PTY, calls `confirmCloseRunningTerminal` against `terminalService.getForegroundProcess({ id })`. If the user cancels, the tab and its running process stay open. If `confirmCloseRunningTerminal === false` or the shell is idle, the tab closes immediately.
- A failed `getForegroundProcess` query continues to be treated as idle (`busy: false`) so closing a tab is never blocked by process inspection errors.

### Settings UI

- **Settings → Terminal** (`TerminalRuntimeSettingsGroup.tsx`, rendered under local Host services):
  - **Default interactive shell:** shared `Select` (no native `<select>`) listing **System default** (with detected default shell path), all detected installed shells, and **Custom executable path…**. Choosing custom reveals a monospace path input with immediate syntax validation and Host executable verification before saving.
  - **Confirm before closing a running terminal:** `SwitchRow` bound to `confirmCloseRunningTerminal` (default on) via `useSettings()`, immediately updating active windows.
- **Terminal header settings popover** (`TerminalHeaderSettingsMenu.tsx`): includes the matching **Confirm before closing a running terminal** checkbox synchronized through `useSettings()`.

## Verification

- `packages/services/test/ptyOutputCoalescer.test.ts`: 2 ms burst coalescing, fixed-deadline latency bound, immediate flush at 64 KiB cap, immediate flush on `flushNow()` and `dispose()`, order preservation, UTF-8 multi-byte split safety, and UTF-16 surrogate-pair safety.
- `packages/services/test/interactiveShellResolver.test.ts`: allowed/detected executable paths, symlink-to-file acceptance vs directory rejection, missing/non-executable fallback with warning, injection/argument/metacharacter/traversal refusal, and `terminalService.create()` integration with `terminalShellPreference`.
- `packages/services/test/terminalHost.test.ts`: existing detached terminal host suite with coalesced output delivery, scrollback attach ordering, and exit tail flush.
- `packages/ui/test/terminalRuntimeUpgrades.test.tsx`: `confirmCloseRunningTerminal` decision matrix (enabled+busy, enabled+idle, opted-out+busy, error-tolerant), `TerminalRuntimeSettingsGroup` shell selector, custom path validation/rejection/save, and close-confirmation toggle.
- Quality gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, and `node scripts/check-workspace-freshness.mjs`.
