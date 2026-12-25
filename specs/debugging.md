# Debugger (DAP) for agents

## Goal

The agent can run a program under a real debugger, stop it at a breakpoint, and read the call
stack and variables instead of guessing from print statements. It uses the Debug Adapter Protocol
(DAP) and the debug adapters the user already installed. Orvlet never downloads, installs or
updates an adapter. When none is found, the `Debug` tool is not offered and nothing else changes.

Design ideas (one model-facing tool with an `action` field, a session tree for adapters that start
child sessions, "still running" instead of a hung step) follow Oh My Pi's DAP support (MIT); no
code was copied from it.

## Ownership

```
agent runtime process (apps/orvlet-cli)
  adapter detection (adapters/src/dap/adapters.ts) ── process-wide cache, fixed table + user file
  DebugSessionManager (adapters/src/dap/manager.ts) ── one per app session (DebugToolPort)
    root session ──stdio or TCP DAP──▶ adapter process group (adapter + debuggee)
      child sessions (startDebugging) ──TCP──▶ same adapter
  Debug tool handler (core/src/tool/handlers/debug*.ts) ── uses the port only
```

- Each app session (one agent session) owns one `DebugSessionManager`, created in bootstrap
  (`bootstrap/src/app/debug-runtime.ts`) and passed to the runtime as `debugPort`. Main, the Local
  Host and the renderer are not involved; nothing new crosses IPC.
- Core sees only `DebugToolPort` (`contracts/src/tools/debug-port.ts`). The handler never spawns
  processes or reads configuration.
- A manager holds at most one **root** session at a time. A root may own child sessions that its
  adapter requests with the `startDebugging` reverse request (for example js-debug for Node
  workers). Launching or attaching while a live root exists fails with a message that names it.
- Paths are resolved against the task's working directory; a remote workspace's sessions run in
  that workspace's runtime (on the remote host), like its shell commands.
- The tool is registered for main sessions only (not subagents or workflow actors).
- The user's own debugger in the desktop app (breakpoint gutter, Run and Debug pane) is a separate
  owner in the window's Local Host (`specs/debug-workbench.md`). The two never share a session,
  breakpoints or adapter process.

## Lifetime and cleanup

| Event | Effect |
| --- | --- |
| `terminate` action | Launched program: `terminate` (when supported) then `disconnect { terminateDebuggee: true }`. Attached process: `disconnect { terminateDebuggee: false }` (the process keeps running). Then the transport closes and the adapter's process group gets SIGTERM, 1 s later SIGKILL. |
| Launch/attach cancelled or failed | The half-started session is torn down the same way before the tool returns. |
| Other actions cancelled | Only that request is abandoned; the session stays. |
| No Debug call for 10 minutes | The whole tree is terminated (sweep every 30 s, unref'd timer). |
| App session closes (lease released) | Every session of the manager is terminated, including one whose launch is still starting (that launch fails and its adapter is ended). |
| Adapter exits by itself | The session becomes `terminated`; pending requests fail with the exit status and the last 4 KiB of stderr. |
| Agent runtime dies (SIGKILL) | The adapter runs in its own process group behind the parent-death watchdog (`specs/process-lifecycle.md`), which ends the group, including a debuggee in that group. |

A program the debugger launched normally lives in the adapter's process group. An adapter that
moves the debuggee to another group still ends it through `disconnect { terminateDebuggee: true }`.

## Adapters

Detection only checks what is installed; it never runs a package manager. Executables are looked
up on the runtime's `PATH` and then in `/opt/homebrew/bin`, `/usr/local/bin`, `~/go/bin` and the
adapter's own well-known folders.

| Name | Found when | Transport | Program types |
| --- | --- | --- | --- |
| `debugpy` | `python3` (or `python`) exists and `import debugpy` resolves (probe below) | stdio: `python3 -m debugpy.adapter` | `.py` |
| `lldb-dap` | `lldb-dap` (or `lldb-vscode`) exists; also looked for in Xcode (`/Applications/Xcode.app/Contents/Developer/usr/bin`), the Command Line Tools and Homebrew LLVM | stdio | native executables (no extension, `.out`), `.c .cc .cpp .cxx .m .mm .swift .rs .zig` sources for breakpoints |
| `dlv` | `dlv` exists | TCP: `dlv dap --listen 127.0.0.1:<port>` | `.go`, a Go package directory |
| `js-debug` | `js-debug-adapter` exists, or `dapDebugServer.js` from vscode-js-debug is in `~/.local/share/nvim/mason/packages/js-debug-adapter/js-debug/src/` or `~/.local/opt/js-debug/src/` together with `node` | TCP: `node dapDebugServer.js <port> 127.0.0.1` | `.js .mjs .cjs .ts .mts .cts .jsx .tsx` |

- **debugpy probe.** The only detection that runs a program: `<python> -c` with an
  `importlib.util.find_spec("debugpy")` check, 3 s timeout, no network, result cached for the
  process. On macOS `/usr/bin/python3` is only probed when the Command Line Tools or Xcode are
  installed, because the stub would otherwise open the "install developer tools" dialog.
- Launch defaults per adapter: debugpy `console: "internalConsole"`, `justMyCode: true`; js-debug
  `type: "pwa-node"`, `console: "internalConsole"`; dlv `mode: "debug"`. Output therefore arrives as
  DAP `output` events. Orvlet does not advertise `runInTerminal`; such a request is answered with
  an error.
- **Selection.** An explicit `adapter` wins. Otherwise launch picks by the program's extension, a
  directory goes to an adapter that accepts directories (dlv), and an existing file without an
  extension goes to lldb-dap. Attach picks the explicit adapter, or the only detected one; with
  several detected adapters the model must name one.
- **Attach.** `pid` → debugpy `processId`, lldb-dap `pid`, dlv `mode: "local", processId`, js-debug
  `processId`. `host` + `port` (a debug server the user started, such as `debugpy --listen`,
  `lldb-server`/`debugserver`, or `dlv dap --listen`) → debugpy `connect: { host, port }`, lldb-dap
  `gdb-remote-hostname`/`gdb-remote-port`, js-debug `address`/`port`; for dlv the DAP client
  connects to that address directly over TCP (no adapter process) and sends `attach
  { mode: "remote" }`.

### Configuration file

Sources, lowest to highest precedence; a later source replaces an entry field by field:

1. The built-in table above (only entries that were detected).
2. **User file** `<storage root>/dap.json` (normally `~/.orvlet/dap.json`). Trusted: may add or
   change adapters. Because it names programs, agent file tools may read but never write it, and
   commands under the private-state guard cannot write it (`specs/tool-approvals.md`,
   `specs/command-sandbox.md`); the user edits it.
3. **Project file** `<workspace>/.orvlet/dap.json`. A cloned repository is not trusted to choose
   programs, so it may only set `disabled`. Every other field is ignored and reported as a warning.

Format: `{ "adapters": { name: entry } }` or a flat `{ name: entry }` map. Entry fields:

| Field | Meaning |
| --- | --- |
| `command` (required for a new adapter) | Executable name or absolute path. |
| `args` | Arguments. With `transport: "tcp"`, `${port}` is replaced by a free loopback port. |
| `transport` | `"stdio"` (default) or `"tcp"`. A TCP adapter's stdout is read and discarded so a debuggee that inherits it never blocks. |
| `env` | Extra environment variables (strings). |
| `extensions` | File extensions this adapter launches, for selection. |
| `acceptsDirectory` | The program may be a directory. |
| `launchDefaults` / `attachDefaults` | Objects merged under the request's own arguments. |
| `disabled` | `true` removes the adapter. |

Invalid files and entries are skipped with a warning (logged once); they never stop the runtime.
A user entry named like a built-in adapter changes only the fields it sets. A configured command
that cannot be found drops the entry with a warning. The tool is offered when at least one
adapter from sources 1–2 is available at session start (detection runs once, bounded by the 3 s
probe); project `disabled` entries are applied when a session starts.

## Client protocol

- Framing: `Content-Length` headers, UTF-8 JSON; an incoming message larger than 16 MiB or a bad
  header is a protocol violation that ends the session. stderr keeps the last 4 KiB.
- `initialize` sends `clientID: "orvlet"`, `adapterID`, `linesStartAt1`/`columnsStartAt1: true`,
  `pathFormat: "path"`, `supportsVariableType: true`, `supportsStartDebuggingRequest: true` and
  `supportsRunInTerminalRequest: false`.
- Handshake: send `launch`/`attach` without waiting for its response, wait for the `initialized`
  event, send the stored breakpoints (`setBreakpoints` per file, `setFunctionBreakpoints`), send
  `configurationDone` when the adapter supports it, then await the `launch`/`attach` response and
  wait up to 5 s (within the deadline) for a first stop.
- Stop on entry: `stop_on_entry` when given; otherwise the program stops at entry only when no
  breakpoints are set yet, and runs to the first breakpoint when some are.
- Reverse requests: `startDebugging` opens a child session on a new TCP connection to the same
  adapter port (TCP adapters only; stdio adapters get an error), runs the same handshake with the
  requested configuration and the stored breakpoints. `runInTerminal` and anything else are
  answered with an error.
- Events: `stopped` records the stop (thread, reason) and makes that session the active one;
  `continued`, `exited`, `terminated` update the state; `output` appends to the session's output
  buffer (64 KiB ring; the oldest text is dropped and the drop is reported once).
- Requests: at most 32 pending per session; each carries the action's remaining time; on timeout or
  cancel the request is abandoned (DAP has no generic cancel; `cancel` is sent when the adapter
  supports it).

## Tool

One tool, `Debug`, with an `action` field. `timeout` (seconds, default 30, 5–300) bounds the whole
action; the tool's own budget is that plus 10 s for cleanup.

| Action | Arguments | Behavior |
| --- | --- | --- |
| `launch` | `program`, `args`, `cwd`, `adapter`, `stop_on_entry`; optionally `file`+`line` or `function` (+ `condition`, `hit_condition`) | Sets that breakpoint first when given (models often pass it here), then starts the program under the adapter (see handshake). Returns the session and, if stopped, the stop details. |
| `attach` | `pid` or `host`+`port`, `adapter`, `cwd` | Attach to a running process or debug server. |
| `set_breakpoint` | `file`+`line` or `function`; `condition`, `hit_condition` | Adds or replaces the breakpoint in the stored set and sends the file's (or all function) breakpoints to every live session. Without a session the breakpoint is kept for the next launch ("pending"). Reports verified state and the adapter's message. |
| `remove_breakpoint` | `file`+`line` or `function` | Removes it from the set and live sessions. |
| `continue`, `step_over`, `step_in`, `step_out` | `thread_id` | Resumes the stopped thread (default: the current stop's thread) and waits for the next stop or the end. If neither happens in time, returns "still running" — never an error, never a hang. When the adapter refuses the request (for example an unknown thread), the error is returned and the program stays stopped where it was. |
| `pause` | `thread_id` | Pauses a running program and waits for the stop. |
| `stack_trace` | `thread_id`, `levels` (default 20, max 200) | Frames of the thread. |
| `threads` | | Threads of the session. |
| `scopes` | `frame_id` (default: top frame of the current stop) | Scopes with their `variables_reference`. |
| `variables` | `variables_reference` | Variables (max 200 shown). |
| `evaluate` | `expression`, `frame_id` | Evaluates in the `repl` context; result capped at 8 KiB. |
| `output` | | Program output received since the previous `output` action. |
| `terminate` | | Ends the tree (see Lifetime). |
| `sessions` | | Lists the root and child sessions with state and stop location. |

`session_id` selects a session of the tree; by default the session that stopped most recently, else
the root. After every stop (launch, attach, continue, steps, pause) the result includes the
location, the top 5 frames and the variables of the top frame's first inexpensive scope (at most 25,
values cut at 200 characters), so the model rarely needs extra calls. Program output that arrived
during the action is appended (at most 4 KiB).

Failures the model can fix (no session, missing arguments, unknown adapter, adapter error
messages, capability not supported) are tool errors with a plain message. "Still running" is a
successful result.

### Result text (contract with the desktop card)

The model-visible text is also what the desktop renders, so its layout is fixed:

```
Session 1 (debugpy): stopped (breakpoint) at app/cart.py:12 in total_price
Stack:
  #1001 total_price  app/cart.py:12
  #1002 <module>  app/cart.py:30
Locals:
  items (list) = [3, 4]
  total (int) = 7
Output:
  loading cart
```

- Line 1 is the header: `Session <id> (<adapter>): <state>`, followed for a stop by
  ` (<reason>) at <path>:<line> in <frame>`; paths are workspace-relative when inside the workspace.
- A section starts with a line `<Title>:` at column 0 (`Stack`, `Locals` or another scope name,
  `Variables`, `Scopes`, `Threads`, `Breakpoints`, `Result`, `Output`, `Sessions`); its items are
  indented by two spaces. Frames read `#<frameId> <name>  <path>:<line>`; variables read
  `<name> (<type>) = <value>` with ` [ref <n>]` when they can be expanded.
- Other text (for example "The program is still running after 30 s.") is plain lines at column 0.

## Approvals and the sandbox

- Read actions (`stack_trace`, `threads`, `scopes`, `variables`, `output`, `sessions`) are
  read-only, low risk, no prompt.
- `set_breakpoint`/`remove_breakpoint` without `condition` or `hit_condition`, `pause` and
  `terminate` only change the debugger's own state: low risk, no prompt.
- `launch`, `attach`, `evaluate`, `continue`, the steps, and a breakpoint with a condition or hit
  condition (conditions run inside the program) ask. The permission panel says "Allow Orvlet to
  debug a program?" with the action ("Start a program in the debugger", "Evaluate an expression in
  the debugged program", …), the subject (program and arguments, process id or address,
  expression or condition) and why: "The debugger runs the program with your permissions (inside
  the command sandbox when one is on); expressions can change the program's state and files."
  They follow the normal approval modes, like Bash (Full access skips the prompt; plan mode refuses
  them). An "always allow" rule for `Debug` covers every debugging action of that project (the
  rule has no per-program content; an input-specific rule would ask again at every step).
  Session-scoped approval is not offered: the permission service only honors session rules for
  tools that always ask, and making Debug always ask would override Full access.
- **Command sandbox.** `launch` and `attach` read the project's command sandbox state
  (`specs/command-sandbox.md`). When a sandboxed mode is enforced, the adapter process — and
  therefore the program it starts — runs inside the same Seatbelt/bubblewrap profile a Bash command
  would get (same writable paths and network setting, `ORVLET_COMMAND_SANDBOX` set). There is no
  per-call escape: to debug outside the sandbox the user changes the project's mode. Known effects:
  debugpy talks to its debuggee over loopback TCP, so it cannot work with network **off**; native
  debuggers (lldb-dap) need process-debugging rights the profile does not grant, so attaching or
  launching under lldb-dap fails inside a sandbox. Such failures are reported with a note naming
  the sandbox, never retried unsandboxed.
- **macOS debugging rights.** Outside any sandbox, lldb still needs the system's permission to
  control a process. With Developer mode off, macOS shows its Developer Tools Access prompt and
  lldb-dap waits for it; if nobody answers, `launch` times out with a hint naming the prompt and
  `sudo DevToolsSecurity -enable`. Orvlet never changes that setting itself.

## Prompt profiles

`Debug` is core-adjacent: Compact sessions offer it when an adapter was detected. The fixture in
`tests/standalone-prompt-profile.test.ts` registers Debug and enables plan mode; the compact system
prompt and 13 core tools measure 7 562 tokens with the runtime estimator (2026-10-01), within the
8 000-token budget. Compact uses shorter approval guidance for `ExitPlanMode` while retaining its
input schema and user-approval flow; Full keeps the complete description. The test asserts that
Debug, Grep and plan approval remain available. User-enabled integration tools add their schemas to
the core budget.

## Desktop card

`packages/ui/src/ToolCallBlocks/renderers/debug.tsx` renders `Debug` calls: the summary line names
the action and its subject (program, `file:line`, expression); the body shows the stop location,
the stack as a list and the variables as a name/type/value list, parsed from the result text
above (`packages/ui/src/lib/debugToolResult.ts`); any other section is shown as text. A result that
does not match the layout is shown as plain text, never dropped.

## Bounds

| Bound | Value |
| --- | --- |
| Incoming message | 16 MiB |
| stderr kept | 4 KiB |
| Output buffer per session | 64 KiB (ring) |
| Pending requests per session | 32 |
| Timeout per action | 30 s default, 5–300 s |
| Idle session | 10 minutes |
| Tool result text | 32 KiB |
| Evaluate result | 8 KiB |
| Variables shown | 200 (25 after a stop) |

## Verification

- `apps/orvlet-cli/packages/adapters/test/dap-*.test.ts` drive a fake adapter
  (`test/fixtures/fake-dap-adapter.mjs`) over stdio and TCP: framing, handshake order
  (breakpoints before `configurationDone`), stop capture, steps, a step that times out and reports
  "still running", pause, evaluate, output ring, `startDebugging` child sessions, adapter crash,
  terminate killing the process group, idle cleanup, lease release, cancel during launch, config
  merging and the project restriction.
- `apps/orvlet-cli/packages/adapters/test/dap-debugpy.integration.test.ts` runs the real debugpy
  adapter when `python3 -m debugpy` is importable (skipped otherwise): breakpoint, locals, step,
  evaluate, terminate with no adapter process left.
- `apps/orvlet-cli/packages/core/test/debug-tool.test.ts` covers the tool entry with a fake port:
  approvals per action, formatting, timeouts.
- `packages/ui/test/debugToolResult.test.ts` covers the result parser and the permission copy.
