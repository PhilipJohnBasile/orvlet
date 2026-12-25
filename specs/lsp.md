# Language servers (LSP) for agents and the file editor

## Goal

The agent can ask the language servers the user already installed for compiler-grade facts:
diagnostics, definitions, references, hover information, symbols and rename edits. After it edits
a file, it sees a short diagnostics summary so it can correct its own mistakes. Everything runs
locally through servers found on this machine. Orvlet never downloads, installs or updates a
language server, and the runtime works normally when none is installed.

Design ideas (a merged server table, stdio servers started on demand, an edit-time diagnostics
summary) follow Oh My Pi's LSP support (MIT); no code was copied from it.

## Ownership

```
agent runtime process (apps/orvlet-cli)
  LspServerPool (adapters/src/lsp) ── one per process, owns every server process
    lease per app/session (LspToolPort) ── released when the session closes
      client per (workspace key, server name) ──stdio JSON-RPC──▶ language server process
  lsp_* tool handlers + Edit/Write decorator (core/src/tool/handlers/lsp*.ts) ── use the port only
```

- The **pool** in the agent runtime owns server processes, their open documents and their
  diagnostics. It applies the same folder trust rule as the editor pool ("Folder trust" under
  "Editor language servers"): before any server is chosen, started or reused for a workspace (and
  for `lsp_diagnostics`/`lsp_symbols` without a file) it checks the trust file on the machine the
  runtime runs on, keyed by the workspace root, its canonical path and, for a remote workspace, its
  identity. An untrusted folder gets the tool status `untrusted` ("Language servers are off until
  this folder is trusted …"); nothing is spawned and no approval is asked or escalated. The runtime
  watches the trust file and stops the servers of a folder whose trust was revoked. Main, the Local Host and the renderer are not involved; nothing of the agent pool
  crosses IPC. The file editor has its own, separate pool in the Local Host ("Editor language
  servers" below); the two never share a process, so an agent tool call can never observe or
  disturb the user's unsaved editor text and vice versa.
- The **workspace key** is `workspaceIdentity?.trim() || workspaceRoot`. Two sessions with the same
  path but different identities (for example a remote session and a local folder) never share a
  server. The server's root is the session's workspace root.
- A remote workspace's servers run in that workspace's runtime (on the remote host), like its
  shell commands.
- Core sees only the `LspToolPort` contract (`contracts/src/tools/lsp-port.ts`). Handlers never
  spawn processes or read configuration.
- Each app/session takes a lease on the process pool; closing the session releases it. When the
  last lease is released, every server is shut down. A server also shuts down after
  `idleTimeoutMs` (default 10 minutes) without requests.

## Server table

Sources, lowest to highest precedence; a later source replaces an earlier entry with the same name
field by field (shallow):

1. **Built-in detection.** A fixed table (`packages/shared/src/language-servers/serverTable.ts`,
   shared by the agent runtime and the Local Host) of well-known servers, used only when its binary is found:
   `typescript-language-server --stdio` (`.ts .tsx .js .jsx .mjs .cjs .mts .cts`),
   `basedpyright-langserver --stdio` or else `pyright-langserver --stdio` (`.py .pyi`),
   `rust-analyzer` (`.rs`), `gopls` (`.go`), `sourcekit-lsp` (`.swift`), and `clangd` (`.c .h .cc
   .cpp .cxx .hpp .hh .m .mm`; `.m`/`.mm`/`.h` go to clangd, never to sourcekit-lsp).
   Binaries are looked up on the runtime's `PATH` and then in `~/.cargo/bin`, `~/go/bin`,
   `/opt/homebrew/bin` and `/usr/local/bin` (GUI launches often have a short `PATH`). Detection only
   checks that an executable file exists; it never runs a package manager.
2. **Enabled plugins' `lspServers`.** Same format as Claude Code plugins: an inline object or a
   relative path to a JSON file inside the plugin; a plugin without the key but with a `.lsp.json`
   at its root uses that file. `${ORVLET_PLUGIN_ROOT}`/`${CLAUDE_PLUGIN_ROOT}` and
   `${ORVLET_PLUGIN_DATA}`/`${CLAUDE_PLUGIN_DATA}` expand in `command`, `args` and `env`. Plugins
   are already approved at installation, so they may declare commands. Server names are namespaced
   as `plugin:<plugin name>:<server>`; a plugin server takes over an extension from a built-in one
   through precedence, not by reusing its name.
3. **User file** `<storage root>/lsp.json` (normally `~/.orvlet/lsp.json`). Trusted: may declare
   any server.
4. **Project file** `<workspace>/.orvlet/lsp.json`. A cloned repository is not trusted to choose
   programs, so project entries may only set `disabled` and `extensionToLanguage`, and the
   top-level `postEditDiagnostics`. Every other field (`command`, `args`, `env`, `settings`,
   `initializationOptions`, …) is ignored and reported in the configuration warnings.

File format (JSON). Either `{ "servers": { name: entry }, "postEditDiagnostics": bool,
"idleTimeoutMs": number }` or a flat `{ name: entry }` map (the Claude Code `.lsp.json` shape).
Entry fields:

| Field | Meaning |
| --- | --- |
| `command` (required unless it only overrides a known name) | Executable name or absolute path. |
| `args` | Arguments. |
| `env` | Extra environment variables (strings). |
| `extensionToLanguage` (required for a new server) | `{ ".ext": "languageId" }`. |
| `initializationOptions` | Sent in `initialize`. |
| `settings` | Answered to `workspace/configuration` and sent once with `workspace/didChangeConfiguration`. |
| `startupTimeout` | Milliseconds for `initialize` (default 20 000, max 120 000). |
| `maxRestarts` | Crash restarts allowed per 10 minutes (default 3, max 10). |
| `disabled` | `true` removes the server. |

`transport` other than `stdio` is rejected with a warning. Invalid files and entries are skipped
with a warning; they never stop the runtime. A user entry named like a built-in server inherits the
built-in's arguments and extensions, so `{ "gopls": { "args": ["-rpc.trace"] } }` only changes the
arguments. When several servers claim an extension, the server whose entry was last set by the
highest-precedence source wins (a user entry for `gopls` therefore outranks a plugin's Go server),
then the earliest name in the file. A configured command that cannot be found is dropped with a
warning, so the file reports "no server" instead of a failed start.

### Code the servers themselves run

Language servers are programs the user installed; some execute or load project code:
rust-analyzer runs Cargo build scripts and proc macros, typescript-language-server prefers the
project's own `node_modules/typescript`, and sourcekit-lsp builds `Package.swift` manifests (and may
resolve SwiftPM dependencies over the network). Orvlet's built-in rust-analyzer entry disables
build scripts, proc macros and check-on-save; a user entry may re-enable them. Servers start only
when the agent calls an `lsp_*` tool or edits a file whose extension a server handles.

Both editor language servers (`packages/services/src/language-servers/editorServerPool.ts` and
`editorServerConnection.ts`) and agent language servers
(`apps/orvlet-cli/packages/adapters/src/lsp/pool.ts`, `client.ts` and `launch.ts`) resolve the
workspace's user-level command sandbox settings (`~/.orvlet/cli/command-sandbox.json`, keyed by
workspace identity `workspaceIdentity?.trim() || workspacePath`; never merged across identities by
path) before spawning a server:

- **Environment scrubbing.** Inherited variables are sanitized (`sanitizeOrvletRuntimeEnv`) and
  filtered through the workspace's shell environment policy (`@orvlet/shared/shell-environment`,
  defaulting to stripping ambient API keys, tokens, passwords and credentials while keeping `PATH`,
  `HOME`, `LANG`, toolchain variables such as `RUSTUP_HOME`/`CARGO_HOME`/`GOPATH`/`VIRTUAL_ENV`,
  and applying explicit policy `set` entries) before merging explicit `spec.env`. Raw Host or
  ambient credentials are never leaked to third-party servers, while explicit server `env` stays
  intact.
- **Default-on macOS Seatbelt guard.** On macOS, both editor and agent language servers launch
  under Orvlet's deny-only Seatbelt guard (`privateStateGuardedLaunch`, plus offline network rules
  when Work offline is active), enforcing Orvlet's private-state rules (`private-state-rules.ts`)
  and the workspace's `denyRead` rules (`compileDenyReadSeatbeltRules`, anchored at the workspace
  root and its canonical real path). An explicit user-level `privateStateGuard` opt-out in
  `~/.orvlet/cli/command-sandbox.json` (never settable from a repository file) disables the
  private-state rules while keeping configured `denyRead` rules enforced. On macOS, missing or
  unexecutable `sandbox-exec` **fails closed** and refuses to start the server rather than running
  unguarded.
- **Non-macOS fallback.** On non-macOS systems (such as Linux), the macOS Seatbelt wrapper does not
  apply, so language servers launch directly while shell-environment-policy env scrubbing remains
  enforced.

## Client protocol

- Transport: stdio with `Content-Length` framing, UTF-8 JSON-RPC 2.0. An incoming message larger
  than 16 MiB, or a malformed header, is a protocol violation: the server is killed and counts as
  a crash. stderr is kept only as the last 8 KiB, for error messages.
- `initialize` sends `processId`, `rootUri`, `rootPath`, one `workspaceFolders` entry, UTF-16
  positions, and client capabilities for text sync (full), publishDiagnostics, definition,
  references, hover (markdown/plaintext), hierarchical document symbols, workspace symbols, rename
  and `workspace/configuration`. `initialized` follows; then `didChangeConfiguration` when
  `settings` is set.
- Server-to-client requests: `workspace/configuration` (answered from `settings` by section),
  `workspace/workspaceFolders`, `client/registerCapability`, `client/unregisterCapability`,
  `window/workDoneProgress/create` (all answered), `window/showMessageRequest` (answered `null`),
  `workspace/applyEdit` (answered `{ applied: false }` — servers never write files). Anything else
  gets `MethodNotFound`.
- Documents: before each query the file is read from disk (at most 4 MiB). Not yet open →
  `didOpen` version 1; open with different text → `didChange` (full text, version + 1). At most 64
  open documents per server; the least recently used is closed with `didClose`.
- Requests time out after 10 s (tools may ask for less) and send `$/cancelRequest`. At most 64
  requests are pending per server; more fail immediately with "busy".
- Diagnostics: `textDocument/publishDiagnostics` are stored per URI (at most 1 000 URIs, 500
  diagnostics each; oldest URIs are dropped). Waiting for a file's diagnostics means: after syncing
  it, wait for a publish for that URI (or a version at least the synced one), then 150 ms for a
  follow-up, bounded by the caller's deadline.
- Shutdown: `shutdown` (2 s), `exit`, wait 1 s, `SIGTERM`, wait 1 s, `SIGKILL`. The pool also
  kills its children when the process exits.

### Crashes and backoff

An unexpected exit rejects pending requests with the exit code and stderr tail. The next request
restarts the server after a backoff of 500 ms × 2^(restarts − 1), at most 8 s. After `maxRestarts`
restarts within 10 minutes, the server is marked failed for the rest of the pool's lifetime and
tools report the last error.

## Tools

All take `file_path` (absolute, or relative to the working directory). Position tools take a
1-based `line`, and either a 1-based `character` (UTF-16 column) or a `symbol` text found on that
line (`occurrence` picks the n-th match, default 1). Results use workspace-relative paths and
1-based positions. Servers that answer with canonical paths (for example `/private/var/…` for a
workspace opened as `/var/…`) are mapped back to the workspace's spelling before display and before
the rename "inside the workspace" check.

| Tool | Behavior | Permission |
| --- | --- | --- |
| `lsp_diagnostics` | With `file_path`: sync the file and wait up to `timeout_ms` (default 4 s, max 15 s) for its diagnostics. Without: diagnostics already reported for this workspace by running servers. Errors first; `min_severity` filters; at most `limit` (default 50, max 200). | read, low risk, no approval |
| `lsp_definition` | `textDocument/definition` (Location or LocationLink), at most 50 locations with the target line text. | read, low risk |
| `lsp_references` | `textDocument/references`, `include_declaration` default true, at most `limit` (default 100, max 500), grouped by file. | read, low risk |
| `lsp_hover` | `textDocument/hover` as plain text/markdown, at most 8 KiB. | read, low risk |
| `lsp_symbols` | With `file_path` and no `query`: document symbols flattened with depth (max 300). With `query`: `workspace/symbol` from the server for `file_path`, or every running server of the workspace when no file is given (max 200). | read, low risk |
| `lsp_rename` | `textDocument/rename` to `new_name`. The WorkspaceEdit is **not applied**. It is returned as exact `Edit` tool calls (`file_path`, `old_string`, `new_string`) whose `old_string` is expanded by whole lines until it is unique in the current file. The model applies them with `Edit`, so every write passes the normal Edit approval, read-before-edit and staleness checks. File create/rename/delete operations and edits outside the workspace are listed, never performed. At most 100 files. | read (it writes nothing), low risk |
| `lsp_code_actions` | `textDocument/codeAction` for the position (or the range to `end_line`/`end_character`), with the file's diagnostics in that range as context (after syncing it and waiting at most 2 s for them), optionally limited by `kind` (`quickfix`, `refactor`, `source`). Without `apply`: a numbered list of at most 50 actions (title, kind, preferred, whether it has an edit). With `apply: N`: action N's `WorkspaceEdit` (resolved with `codeAction/resolve` when the server supports it and the action has none) returned as exact `Edit` tool calls, exactly like `lsp_rename`, **never applied**. An action that only runs a server command is listed as such and cannot be applied by this tool (the client answers `workspace/applyEdit` with `applied: false`, so a server command could not change files anyway). | read (it writes nothing), low risk |

No server → the tool succeeds with a clear message, e.g. "No language server for .rs files. Install
rust-analyzer (for example `rustup component add rust-analyzer`) and make sure it is on PATH, or
configure one in ~/.orvlet/lsp.json." A server without the capability says so. A crashed or failed
server reports its exit and stderr tail. These are tool results, not runtime errors.

The tools are registered for main sessions and subagents whenever the pool is available; subagents
with a fixed tool allowlist (such as Explore) only get them when the allowlist names them. The
compact prompt profile does not offer them (its tool set is fixed in
`core/src/tool/prompt-profile-tools.ts`); compact sessions still receive post-edit diagnostics.

## Post-edit diagnostics

After a successful `Edit` or `Write`, when post-edit diagnostics are enabled and a server handles
the file's extension:

1. The file is synced to its server (starting it if needed).
2. The runtime waits at most 2.5 s in total (including a cold start) for that file's diagnostics.
3. A summary is appended to the tool's model-visible text: counts by severity, then up to 10
   diagnostics (errors first, then warnings; information and hints are only counted) as
   `path:line:col severity [source code] message`, capped at 2 KiB. A clean file adds
   `LSP diagnostics (server): no errors or warnings.`

When no server handles the extension, nothing is started and the edit result is unchanged; the
check is a synchronous table lookup after the first configuration load. A timeout or failure
appends nothing (a server still starting keeps starting for the next call). The edit's output
object, display and approvals are unchanged; only the model-visible text grows. The user file or
project file can turn it off with `"postEditDiagnostics": false`.

## Bounds summary

| Bound | Value |
| --- | --- |
| Incoming message | 16 MiB |
| stderr kept | 8 KiB |
| Pending requests per server | 64 |
| Open documents per server | 64 (LRU) |
| File synced | 4 MiB |
| Stored diagnostics | 1 000 URIs × 500 |
| Tool result text | 64 KiB |
| Post-edit wait / text | 2.5 s / 2 KiB, 10 items |

## Editor language servers (Local Host)

The file editor (`specs/file-editor.md`, "Language intelligence") gets completion, hover, signature
help, go to definition, find references, rename, code actions, formatting and diagnostics from the
same kind of servers, run by a second, independent pool in the window's **Local Host**.

### Ownership

```
renderer (file editor, one window)
  LSPClient (@codemirror/lsp-client, MIT) per (workspace key, server) ── shared by that window's editors
    transport: ILanguageServerService.send / onDynamicMessage(connectionId)   (validated both ways)
Local Host (packages/services/src/language-servers)
  EditorLanguageServerPool ── owns every editor server process of this window
    connection per (workspace key, server name) ──stdio JSON-RPC──▶ server (own process group + watchdog)
```

- The **Local Host** owns the processes; Main is not involved and the agent runtime's pool is not
  used. Server processes are started, stopped and restarted only by the pool.
- The **renderer** owns the LSP session state (the `initialize` exchange, open documents and their
  versions, pending requests): the Host relays messages and never keeps a second copy of documents.
  The renderer sends the editor's *draft* text, so the server sees unsaved typing; the file on disk
  is changed only by the editor's Save (or by an explicit multi-file rename/code action, below).
- The **workspace key** is `workspaceIdentity?.trim() || workspacePath`. A connection belongs to one
  key; a remote workspace and a local folder with the same path never share a server. Only local
  workspaces are served: the renderer asks the Local Host only for a workspace without a remote
  session, and a remote workspace's editor says "Language servers run only for local projects."
- The server's working directory, `rootUri`, `rootPath` and single `workspaceFolders` entry are the
  workspace path, which the Host checks is an existing directory other than the file system root
  and the home folder; the requested file must be inside it.
- **Folder trust.** Language servers load and run code from the project: typescript-language-server
  loads the project's own `node_modules/typescript` (its `tsserver.js`), rust-analyzer honors the
  project's `.cargo/config.toml` (for example a `rustc-wrapper`), sourcekit-lsp builds
  `Package.swift`, gopls may download the toolchain `go.mod` asks for. The editor therefore starts
  a server only in a folder with an explicit **trusted** decision in the folder trust file of the
  machine that runs it (`specs/tool-approvals.md`, "Folder trust";
  `isLanguageServerFolderTrusted` in `@orvlet/shared/language-servers-node`), checked on every
  `connect` before anything is spawned or reused. Like hooks and environment scripts
  (`specs/project-config-trust.md`), language servers **fail closed**: a missing or unreadable trust file, a file that was never migrated and an
  undecided folder all mean off. The lookup uses the folder the server runs in, by its path and its
  canonical path (symbolic links resolved); an explicit `untrusted` for either wins, and a different
  `workspaceIdentity` never trusts a local folder. An untrusted folder gets `{ status: "untrusted" }`
  and the editor offers **Trust folder** (accessible label: "Trust this folder and start language servers"), which records the user's
  explicit decision and connects again. No server is started to "try" first, and the Host has no
  per-window list of open workspaces, so the folder's trust record is also what keeps a renderer
  from starting a server for an arbitrary path. **Revoking trust** stops running servers: every
  Local Host (one per window) watches the trust file and, when it changes, stops the servers of any
  folder that is no longer trusted, telling their editors "Language servers stopped: this folder is
  no longer trusted." (the editor then offers to trust it again). Because nothing runs in an
  untrusted folder, no attempt is made to point tsserver at another TypeScript. Servers are chosen by the file's extension from the same merged table as the agent: built-in
  detection, the user file `<storage root>/lsp.json` and the project file's restricted fields
  (`disabled`, `extensionToLanguage`). Plugin `lspServers` are used by the agent only.

### Protocol (`ILanguageServerService`, channel `language-servers`)

Every request and every message is validated at runtime on the Host
(`packages/shared/src/language-servers/editorProtocol.ts`, zod); the renderer validates the
results and events it receives with the same schemas. An invalid call is refused with an English
error and nothing is spawned.

- `connect({ workspacePath, workspaceIdentity?, filePath, clientId })` →
  - `{ status: "ready", connectionId, serverName, languageId, rootUri, reused }`;
  - `{ status: "none", extension, suggestion? }` — no server handles the extension; `suggestion`
    names a built-in server and its install command when one would;
  - `{ status: "untrusted", serverName, message }` — the folder is not trusted for automation;
    nothing was started;
  - `{ status: "blocked", serverName, message }` — the server failed to start five times within
    a minute (`@orvlet/shared/restart-backoff`); it starts again only after **Try again** in
    Settings → Language servers;
  - `{ status: "failed", serverName?, message }`.
  `clientId` is a random id the renderer creates once per page load. `connect` for a live
  connection of the same key and server returns it (`reused: true`) when the `clientId` matches;
  a different `clientId` (the window reloaded, so its old `LSPClient` is gone) shuts the old process
  down and starts a new one, because a server accepts only one `initialize`.
- `send({ connectionId, message })`: one JSON-RPC 2.0 message as JSON text, at most 16 MiB. A
  message for an unknown or closed connection is refused with "The language server connection
  closed." (stale-connection rule: ids are never reused). The Host rewrites the first `initialize`
  request: `processId` becomes the Host's pid, `rootUri`/`rootPath`/`workspaceFolders` the checked
  workspace, and `initializationOptions` the server entry's value (the renderer's are ignored). A
  second `initialize` on the same connection is refused. Messages sent before the process is ready
  are queued in order (at most 256).
- `onDynamicMessage(connectionId)`: every message from the server, as JSON text, in order.
- `onDynamicState(connectionId)`: `{ state: "running" | "exited" | "failed", message? }`. An
  unexpected exit reports the exit code and the last 8 KiB of stderr. The Host never restarts an
  editor server on its own (no hidden retries); the renderer shows "The language server stopped."
  and the next `connect` (reopening the file or **Restart** in settings) starts it again, subject to
  the backoff above.
- `release({ connectionId, clientId })`: the renderer calls it when the last editor using the
  connection closes; the Host shuts the server down (`shutdown` 2 s, `exit`, SIGTERM to the process
  group after 1 s, SIGKILL 1 s later). The Host also shuts every server down when it is disposed, and
  the parent-death watchdog ends a server's group when the Host dies (`specs/process-lifecycle.md`).
- Server-to-client requests answered by the Host (and not forwarded): `workspace/configuration`
  (from the entry's `settings` by section, `null` otherwise), `workspace/workspaceFolders`,
  `client/registerCapability`, `client/unregisterCapability`, `window/workDoneProgress/create`,
  `window/showMessageRequest` (`null`) and `workspace/applyEdit` (`{ applied: false }` — servers never
  write files; code actions and renames are applied by the editor). One exception: while a
  `workspace/executeCommand` request the editor sent is unanswered (at most 8 tracked, each for at
  most 60 s; the list is cleared when the server stops), a
  `workspace/applyEdit` is forwarded to the editor, which applies it only for the code action the
  user is running (`specs/file-editor.md`, "Code actions") and otherwise answers `applied: false`.
  The Host adds `workspace.applyEdit: true` to the client capabilities of `initialize`. Other
  server requests are forwarded to the renderer, which answers `MethodNotFound`.
- Bounds: 16 MiB per message in either direction, 8 KiB of stderr kept, 256 queued messages, at
  most 8 running editor servers per Host (`connect` beyond that fails with "Too many language
  servers are running. Close some files or stop a server in Settings → Language servers.").
  Messages are never logged; methods and sizes may be.

### Language server manager (Settings → Language servers)

- `listServers({ workspacePath?, workspaceIdentity? })`: every built-in and user-configured server
  with its source, extensions, the executable found on PATH (or "Not installed"), whether it is
  disabled in the user file, its running editor connections, the backoff state and last error, and,
  for built-ins, the exact install and update commands. Configuration warnings are listed.
- `installServer({ name, action: "install" | "update" })`: an **explicit user action** only (the
  row shows the command in full, and the settings page asks for confirmation before it runs). It
  runs the built-in's fixed argv, never through a shell and never for a user-defined server:

  | Server | Install | Update |
  | --- | --- | --- |
  | typescript-language-server | `npm install -g typescript-language-server typescript` | `npm install -g typescript-language-server@latest typescript@latest` |
  | pyright | `npm install -g pyright` | `npm install -g pyright@latest` |
  | rust-analyzer | `rustup component add rust-analyzer` | `rustup update` |
  | gopls | `go install golang.org/x/tools/gopls@latest` | same |
  | sourcekit-lsp, clangd | none: "Install Xcode or the Command Line Tools." | none |

  The package manager is looked up like a server binary; a missing one fails with "npm was not
  found on PATH." before anything runs. One install at a time per Host, 10-minute limit, output kept
  as the last 16 KiB and returned with the exit code; it runs in its own process group behind the
  watchdog. Nothing is downloaded at startup, on a timer or when a file opens; this is the only
  network action of the feature, performed by the package manager the user already has, with the
  user's own environment.
- `checkVersion({ name })`: runs the found executable with `--version` (5 s, output capped at
  1 KiB) and returns the first line. Explicit (a button), never automatic.
- `setServerEnabled({ name, enabled })`: sets or clears `disabled` for that server in the user file
  `<storage root>/lsp.json`, preserving every other field. A file that is not valid JSON is never
  rewritten (the call fails with the parse error). The agent reads the same file, so disabling a
  server also removes it from the agent's `lsp_*` tools; the settings row says so. The change is
  made under the file's lock (`withFileLock`), so concurrent changes are never lost; a symbolic
  link is followed (the link stays a link) and the file keeps its permission bits. It is written to
  a temporary file next to the real file and renamed.
- `restartServer({ name })`: clears the backoff (**Try again**) and stops that server's running
  editor connections; open editors reconnect when their file is next opened.
- `stopServer({ name })`: stops its editor connections.
- `userConfigPath()`: the user file's path, shown in the settings page with **Reveal in Finder**.

## Verification

- `apps/orvlet-cli/packages/adapters/test/lsp-*.test.ts` drive a fake stdio server
  (`test/fixtures/fake-lsp-server.mjs`): initialize, diagnostics push, definition, references,
  hover, symbols, rename to edit proposals, crash and restart with backoff, request timeout,
  configuration merging and project restrictions, and the no-server path.
- `apps/orvlet-cli/packages/adapters/test/lsp-trust.test.ts`: the agent pool starts nothing with no
  trust file, an unmigrated file, an undecided or an untrusted folder (tool status `untrusted`),
  starts in a trusted folder and stops when the trust file revokes it; with typescript-language-server
  installed, a planted `node_modules/typescript/lib/tsserver.js` never runs in an untrusted folder.
  `packages/services/test/languageServerPool.test.ts` covers the same for the editor pool (fail
  closed, canonical-path and identity keys, revocation through the watched file).
- `apps/orvlet-cli/packages/core/test/lsp-tools.test.ts` covers the tool entries with a fake port,
  including the Edit/Write decorator (appended summary, no delay without a server).
- `packages/services/test/languageServerPool.test.ts` drives the Local Host pool against a real
  stdio LSP server script (`packages/services/test/fixtures/tiny-lsp-server.mjs`): connect and relay
  both ways, the rewritten `initialize`, a second `initialize` refused, answered server requests,
  `workspace/applyEdit` refused, stale connection ids, reuse by `clientId` and restart on a new one,
  crash reporting without restart, release and shutdown, message bounds and input validation; the
  manager's listing, `setServerEnabled` (preserving the file, refusing invalid JSON), install with a
  missing package manager, and `checkVersion`. When `typescript-language-server` is already installed
  on the machine (the test never downloads it), the same file opens a TypeScript project through
  the pool and gets diagnostics, completion, hover, definition, references, rename edits and code
  actions from it; otherwise that case is skipped and says so.
- `packages/ui/test/languageServerEditor.test.ts` runs a real CodeMirror view with
  `@codemirror/lsp-client` against the tiny server through an in-memory transport: diagnostics become
  lint markers, next/previous problem, the quick-fix menu applies a WorkspaceEdit as one undoable
  change, rename applies to the current file and plans the other files, and "Fix with agent" builds
  the message with the diagnostic.
- `tests/lsp-sandbox-env.test.ts` covers editor and agent LSP env scrubbing (ambient secrets
  stripped, toolchain vars and explicit `spec.env` preserved, workspace `environment` policy
  applied), macOS Seatbelt private-state + `denyRead` enforcement on real editor and agent LSP
  subprocesses, `privateStateGuard` opt-out retaining `denyRead`, non-macOS safe fallback, and
  missing `sandbox-exec` fail-closed refusal.
- A real run against installed servers (for example typescript-language-server or sourcekit-lsp on
  a temporary project with a deliberate error) is reported separately; it is not part of the unit
  tests.
