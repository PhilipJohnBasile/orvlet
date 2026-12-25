# Run and Debug workbench (desktop)

## Goal

The user can debug a program of a local workspace from the app, the way an editor's debugger
works: click the file editor's gutter to set a breakpoint, start the program (or attach to one
that is already running), see where it stopped, step, and read the call stack, variables, watch
expressions and program output. The same pane holds the Test Explorer (`specs/test-explorer.md`).

It uses the Debug Adapter Protocol (DAP) and debuggers that are already on this Mac. Orvlet never
downloads, installs or updates a debug adapter. When none is found, the pane says so and nothing
else changes.

The agent's `Debug` tool (`specs/debugging.md`) is a separate debugger that lives in the agent
runtime. This document covers only the user's debugger in the window's Local Host.

## Ownership

```
renderer (one window)
  Run and Debug side pane tab (packages/ui/src/run-debug) ── view + commands, no session state
  file editor breakpoint gutter (codemirror/debugGutter.ts) ── view of the Host's breakpoints
    hooks: useDebugWorkbench / useTestExplorer ── subscribe to IDebugWorkbenchService / ITestExplorerService
Local Host (packages/services/src/debug-workbench)
  DebugWorkbenchService ── one per Host; owns every user debug session and the breakpoint store
    workspace state per workspace key
      breakpoints (persisted) ── the only copy; editors and the pane read them from events
      at most one root session ──DAP──▶ adapter
        stdio adapter process group (debugpy, lldb-dap) behind the parent-death watchdog
        or the built-in Node adapter (in the Host) ──CDP over loopback WebSocket──▶ node --inspect-brk child (own process group)
  TestExplorerService ── discovery and test runs (specs/test-explorer.md)
```

- **Workspace key** = `workspaceIdentity?.trim() || workspacePath`. Breakpoints and sessions are
  stored per key; two workspaces with the same path and different identities never share them.
- **Local workspaces only.** The services are registered only by a Local Host that is not a
  desktop-attached remote Host, like the editor language servers. For a remote workspace the pane
  shows "Run and Debug is available for local workspaces." and makes no calls. A remote identity
  is never mapped onto a local path.
- **Single owner.** The Host service is the only owner of breakpoints, sessions, stop state and
  output. The renderer keeps no second copy: it renders the latest snapshot event and sends
  commands. Watch expressions are a per-window view preference (the renderer keeps the list and
  asks the Host to evaluate them after each stop).
- **No sharing with the agent.** User sessions are owned by the Local Host and are labelled "You"
  in the pane; the agent's sessions are owned by its agent runtime and appear only in its `Debug`
  tool cards. Neither can drive, observe or end the other's session, and breakpoints are not shared
  (the agent keeps its own set). A future shared session must name one owner and hand control over
  explicitly; until then there is no path between the two.
- The renderer calls the services only through hooks; the Host never imports UI code.

## Adapters

Detection checks what is installed and never runs a package manager or the network.

| Name | Found when | Transport | Programs |
| --- | --- | --- | --- |
| `node` (built-in) | a `node` executable is on the Host's `PATH` or in `/opt/homebrew/bin`, `/usr/local/bin` | In the Host: launches `node --inspect-brk=127.0.0.1:0 <program>` and speaks the Chrome DevTools Protocol to it over a loopback WebSocket | `.js .mjs .cjs .ts .mts .cts` (TypeScript through Node's type stripping) |
| `debugpy` | `python3` exists and `import debugpy` resolves (3 s probe, same rules as `specs/debugging.md`, including the macOS `/usr/bin/python3` stub rule) | stdio: `python3 -m debugpy.adapter` | `.py` |
| `lldb-dap` | `lldb-dap` (or `lldb-vscode`) exists on `PATH`, in Xcode, the Command Line Tools or Homebrew LLVM | stdio | native executables, `.c .cc .cpp .m .mm .swift .rs` sources for breakpoints |

- Detection runs once per Host (cached) and when the pane asks to refresh.
- Selection: an explicit adapter wins; otherwise the program's extension picks one; a file without
  an extension goes to lldb-dap.
- **Built-in Node adapter.** It is a small DAP implementation in the Host
  (`nodeInspectorAdapter.ts`) over Node's own inspector, not a download. It supports:
  `initialize`, `launch`, `attach` (a loopback inspector port; a process id is attached by sending
  it `SIGUSR1`, which makes Node open its inspector on the default port 9229), `setBreakpoints`
  (line and condition; hit conditions are refused with a message), `configurationDone`, `threads`
  (one thread, "Main thread"), `stackTrace`, `scopes`, `variables`, `evaluate`, `continue`,
  `next`, `stepIn`, `stepOut`, `pause`, `disconnect`, `terminate`. Program stdout/stderr become
  `output` events; Node's own inspector banner lines are not shown. When the program ends, the
  adapter closes the inspector connection (Node otherwise waits for the debugger) and sends
  `exited` and `terminated`. The inspector only listens on `127.0.0.1`; attach accepts only
  `127.0.0.1`, `localhost` or `::1`.
- Launch defaults: debugpy `console: "internalConsole"`, `justMyCode: true`. Orvlet answers
  `runInTerminal` and `startDebugging` reverse requests with an error (no child sessions here).
- Attach by address accepts loopback hosts only (the workbench makes no remote network
  connections). Attach by process id is offered for `node` and `debugpy`; lldb-dap attach needs
  macOS debugging rights and may show the system's Developer Tools Access prompt, which Orvlet
  never answers or changes.

## Session lifecycle

One root session per workspace key. Starting another while one is live fails with "A debug session
is already running in this workspace. Stop it first."

Handshake (same order as `specs/debugging.md`): `initialize` (`clientID: "orvlet-desktop"`,
lines/columns start at 1, `pathFormat: "path"`, `supportsRunInTerminalRequest: false`), send
`launch`/`attach` without waiting, wait for `initialized` (10 s), send every breakpoint of the
workspace (`setBreakpoints` per file), `configurationDone` when supported, then await the
`launch`/`attach` response (30 s). Stop on entry only when the user ticks "Stop at the first line".

| Event | Effect |
| --- | --- |
| `stopped` | State `stopped`; the Host fetches threads and the stopped thread's stack (up to 50 frames) and publishes them with the stop reason. |
| `continued` | State `running`; stop and stack are cleared. |
| `output` | Appended to the session's output (64 KiB ring; the oldest text is dropped and "(earlier output was dropped)" is shown once). Telemetry output is ignored. |
| `breakpoint` | The breakpoint's verified state and message are updated. |
| `exited` / `terminated` / adapter exit / connection closed | State `ended` with the exit code or reason (the last 4 KiB of adapter stderr when it crashed). The ended session stays visible until the next launch or "Clear". |
| Stop (user) | Launched program: `terminate` when supported, then `disconnect { terminateDebuggee: true }`; attached program: `disconnect { terminateDebuggee: false }`. Then the adapter's process group gets SIGTERM and, 1 s later, SIGKILL. |
| Host shutdown | Every session is stopped the same way; the parent-death watchdog ends adapter groups if the Host dies first. |

Requests carry a timeout (10 s for inspection, 30 s for launch/attach); at most 32 pending per
session. Stepping returns as soon as the adapter accepts the request; the stop arrives as an event.

## Breakpoints

- Stored per workspace key as `{ path (absolute), line, condition? }`, at most 1 000 per workspace.
  Persisted in `<data root>/debug-workbench/breakpoints.json` (written asynchronously, atomically,
  debounced 250 ms; an unreadable file is reported once and replaced on the next change, never
  deleted silently). Only paths inside the workspace are accepted.
- Commands: toggle at a line, set/clear a condition, remove, remove all. Each change is sent to the
  live session for that file (`setBreakpoints` with the file's full list) and the adapter's answer
  (verified, actual line, message) is published. Without a session a breakpoint shows as
  "not bound" (hollow marker).
- Lines are the file on disk's lines. Editing a file does not move its breakpoints (the gutter maps
  them through unsaved edits for display only).

## Protocol (renderer ↔ Local Host)

Services: `IDebugWorkbenchService` (`debug-workbench` channel) and `ITestExplorerService`
(`test-explorer` channel). Every request is parsed with the zod schemas of
`@orvlet/shared/debug-workbench` in the Host; every event is parsed again in the renderer hook,
and an event that does not match is dropped with a warning (never partially applied).

| Call | Result |
| --- | --- |
| `listAdapters({ refresh? })` | Detected adapters: name, label, extensions, attach kinds. |
| `getState({ workspace })` | The current snapshot. |
| `onDynamicState(workspaceKey)` | Snapshot events: breakpoints, session (id, adapter, program, state, stop, threads, frames, output tail, exit), adapters; the current snapshot first. Bounded: 200 frames, 64 KiB output. |
| `toggleBreakpoint`, `setBreakpointCondition`, `removeBreakpoint`, `clearBreakpoints` | New snapshot is published. |
| `launch({ workspace, program, args?, cwd?, adapter?, stopOnEntry? })` | `{ sessionId }` or an error with a plain message. |
| `attach({ workspace, adapter, port? , host?, pid? })` | Same. |
| `control({ workspace, sessionId, action, threadId? })` | `continue`, `pause`, `stepOver`, `stepIn`, `stepOut`. A stale `sessionId` fails with "That debug session has ended." |
| `stop({ workspace, sessionId })` | Ends the session (table above). |
| `scopes`, `variables`, `evaluate` | Inspection of the current stop; values cut at 4 KiB, 500 variables per request. |
| `clearEnded({ workspace })` | Removes an ended session from the snapshot. |

Every call that names a session also names its workspace; a session of another workspace key is
treated as unknown (stale-run defense).

## Interface

- **Run and Debug** is a side pane tab (one per workspace), opened from the side pane's "+" menu
  and from the empty side pane's "Open tab" list (local workspaces only). It has three sections:
  **Debug**, **Tests** (`specs/test-explorer.md`) and **Tasks** (`specs/workspace-tasks.md`:
  tasks in terminal tabs, pipelines and shadow checks). Opening a file from the pane (a frame, a breakpoint, a test failure)
  opens it in the editor at that line.
- **Debug section.** Without a session: a launch form (program path relative to the workspace,
  arguments, adapter picker showing only detected adapters, "Stop at the first line") and an attach
  form (adapter, port or process id). With a session: a toolbar (Continue, Pause, Step over, Step
  into, Step out, Stop) whose buttons are enabled only in the matching state; the state line
  ("Paused on breakpoint at src/cart.ts:12", "Running", "Ended (exit code 1)"); **Call stack**
  (click a frame to select it and open its file at the line); **Variables** of the selected frame
  (expandable, loaded on demand); **Watch** (add/remove expressions, evaluated after each stop in
  the selected frame); **Breakpoints** (list with remove, "Remove all"); **Debug console** (output
  and an expression input evaluated in the selected frame).
- **File editor.** A breakpoint gutter left of the line numbers for local workspaces: click toggles a
  breakpoint (filled marker = bound, hollow = not bound, with the adapter's message as tooltip);
  the current stop's line in that file is highlighted with an arrow marker and a line background.
- No keyboard shortcut steals the editor's keys; toolbar buttons have labels and tooltips.

## Security

- Starting, attaching, stepping and evaluating are explicit user actions in the user's own local
  workspace: no approval prompt, not sandboxed, and never triggered by the agent or by repository
  content. The workbench never reads a repository's configuration to choose a program to run.
- **Folder trust.** Launching or attaching runs or controls project code, so it needs a trusted
  folder: the Host checks the same folder trust gate as editor language servers and recipes
  (`isAutomationAllowed`) before anything starts, and refuses with "Trust this folder to run and
  debug its code." The pane shows "Trust this folder to run and debug" with a Trust button and
  keeps Start, Attach, Run and Debug test disabled until then. Breakpoints can be set without
  trust (they run nothing).
- **Local folders only.** A workspace whose identity is set, differs from its path and is a remote
  identity or not an absolute path is refused ("Run and Debug is available for local
  workspaces."): a path alone never stands in for a remote workspace.
- **Confinement.** The program and the working directory are resolved against the workspace and
  must be inside it after resolving symbolic links (`realpath`); anything else is refused. The
  renderer-facing launch request has no runtime-argument field; only the Host's own "Debug test"
  path adds Node runtime arguments (the test runner flags).
- **Attach.** By address: the host must be `127.0.0.1`, `localhost` or `::1`, and the inspector's
  advertised `webSocketDebuggerUrl` must name the same loopback host and port (a listing that
  points elsewhere is refused). By process id (Node): the process must belong to the current user
  and its executable must be `node` (checked with `ps` before `SIGUSR1` is sent); otherwise nothing
  is signalled.
- **Environment.** The debuggee and adapters get the Host environment filtered by the shell
  environment policy (`specs/shell-environment-policy.md`: secret-looking variables removed, the
  policy's include/exclude/set applied), without `ORVLET_*`, `ELECTRON_*`, `TSX_*`, `NODE_OPTIONS`
  and `NODE_TEST_CONTEXT`.
- **Watch expressions** are evaluated without side effects where the adapter supports it (the
  built-in Node adapter passes `throwOnSideEffect`; an expression that would change state shows
  "Not evaluated: the expression has side effects"). The debug console evaluates with side
  effects; its input says so.
- The Host logs session starts and ends through `createServiceLogger("debug-workbench")` without
  program arguments, expressions or variable values.

## Bounds

| Bound | Value |
| --- | --- |
| Root sessions per workspace key | 1 |
| Breakpoints per workspace key | 1 000 |
| Output ring per session | 64 KiB |
| Frames per stop | 50 (snapshot) / 200 (request) |
| Variables per request | 500 |
| Value text | 4 KiB |
| Pending requests per session | 32 |
| Launch / attach timeout | 30 s |
| Other request timeout | 10 s |

## Verification

- `tests/debug-workbench-service.test.ts` drives `DebugWorkbenchService` end to end with the real
  Node adapter (a real `node --inspect-brk` child) and, when `import debugpy` works, the real
  debugpy adapter: toggled breakpoints bind on launch, stop events publish frames, scopes and
  variables, evaluate, step, pause, conditional breakpoints, TypeScript, attach to a loopback
  inspector (other hosts refused), stop kills the process group while detach leaves an attached
  program running, workspace keys stay separate, stale session ids are refused, persistence
  round-trips.
- `tests/debug-workbench-security.test.ts` (ported from the independent review probes): untrusted
  folders start nothing, remote identities are refused, program/cwd confinement including symbolic
  links, no renderer runtime arguments, attach host and inspector-listing checks, attach by pid
  only for the user's node processes, environment filtering, side-effect-free watch expressions,
  reporter spoofing and output limits, cancel ending grandchildren, and a debuggee ended by the
  watchdog when its Host is killed.
- `packages/ui/test/debugGutter.test.ts` covers the gutter's markers, the paused line, mapping
  through unsaved edits, and the pane's helpers.
- The desktop pane is checked in one isolated Electron instance (see the package report).

## Hover values (row 2685)

While a session is stopped, hovering an identifier (or dotted chain such as `user.address.city`) in the editor evaluates it in the top frame with context `hover` and shows the value in a tooltip. A value with `variablesReference > 0` has an expander: each level's fields or items are fetched with `variables` only when expanded, and nested levels expand the same way, in place. The hover is inactive unless the session is stopped; a failed evaluation shows no tooltip. Implemented in `packages/ui/src/file-editor/codemirror/debugHover.ts` and wired through `EditorDebugMarks.inspector`.
