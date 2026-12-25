# Plugin surfaces and host API: panels, views, storage, database and routes

## Goal

A plugin can add its own user interface to Orvlet — a **panel** in the side pane (a widget such as a
dashboard, a board or a form) and a **view** that shows a tool's result its own way — keep data of
its own (small values in its **storage**, tables in its own SQLite **database**) and answer **HTTP
routes** from programs on this computer. This covers the host API of Osaurus plugins (routes, UI,
storage and a per-plugin database) and the UI widget and tool-result renderer extension points of
Pi. No code was copied from either.

**Decision (row 340): key-value storage alone does not count as the plugin "DB".** Osaurus gives
each plugin its own SQLite database that the plugin's code queries with parameterized SQL; a
key-value file cannot hold tables, indexes or queries. Orvlet therefore keeps the key-value storage
for small values and adds a per-plugin SQLite database ("Plugin database" below) that the plugin's
surfaces (through the Host) and the plugin's own extensions (routes and tools) share.

## Security model (the rule for every surface)

- Plugin interface code runs **only in the artifact sandbox** used by MCP Apps (`specs/mcp-apps.md`,
  `specs/artifacts.md`): a `<webview>` in the `persist:orvlet-artifacts` partition, its own
  `orvlet-artifact://` origin per workspace, plugin and surface, the artifact content security policy
  (no network, no frames, no forms), no Orvlet IPC (`desktopIpcSenderGate`) and default-deny
  permissions. It never runs in the Orvlet interface (the privileged renderer), in Main or in the
  Local Host.
- The only channel out of the sandbox is the MCP Apps bridge (`McpAppBridgeHost`, JSON-RPC 2.0,
  validated, size and rate limited). Through it a plugin surface can read the data Orvlet handed to
  it (a view's tool input and result) and use **only the host-mediated actions its plugin declared
  for it** ("Declared capabilities" below): its own storage, its own database, asking to open a
  link, suggesting a message. It gets no credentials, no provider or model access, no file system,
  no approval power and no tool call: every `tools/call` other than the storage and database methods
  is refused ("Plugin views can only use their plugin's storage and database."). Opening a link asks
  the user first, as for MCP Apps.
- Surfaces exist only for **enabled** plugins of the workspace; a disabled or uninstalled plugin's
  open panels show "This plugin is not enabled." Files are read by the Host that owns the
  workspace, contained in the plugin root after `realpath` (`resolvePluginContainedPath`), at most
  512 KiB of HTML per surface.
- **First-frame `data-theme` and `color-scheme` anti-flash (row 3318):** When Main serves a
  sandboxed plugin surface or MCP App HTML document (`mode === "mcp-app"`) over `orvlet-artifact:`,
  `artifactProtocolHandler` resolves the current appearance (`"dark"` or `"light"` from Main's
  `nativeTheme.shouldUseDarkColors`) and injects BOTH `data-theme="dark"|"light"` and
  `style="color-scheme: dark|light"` onto the opening root `<html>` tag before the first frame
  paints and before the `ui/initialize` bridge handshake completes so native scrollbars and form
  controls never flash white. Existing attributes on `<html>` (including `style` and `data-theme`)
  and `<script>`/`<style>` CSP hashes/nonces are never mutated: when `<html>` already carries an
  inline `style` attribute or when a `<meta http-equiv="Content-Security-Policy">` restricts
  `style-src`/`style-src-attr` via nonces or hashes, `injectInitialThemeOnHtml` leaves inline styles
  untouched and falls back to injecting `<meta name="color-scheme" content="dark|light">` into
  `<head>` (if not already present). Leading document trivia (UTF-8 BOM, whitespace, HTML comments,
  `<!doctype ...>`) and the opening `<html>` tag are scanned in strictly linear time (no regex
  backtracking on untrusted plugin HTML). Documents without a leading root `<html>` tag (HTML
  fragments) or with an existing `data-theme` attribute are returned unchanged, and non-`mcp-app`
  artifacts are untouched. Verification:
  `packages/desktop/test/desktopCrashParallelShutdownAndBrowser.row3318.test.ts`.

## Files in a plugin

- **Panels**: `panels/<id>.html` (`<id>` matches `[a-z0-9][a-z0-9-]{0,39}`), at most 16. The title is
  the page's `<title>` (at most 80 characters), else the id. An optional `panels/<id>.json` next to
  it declares the panel's capabilities (`{ "capabilities": [...] }`, see "Declared capabilities").
- **Views**: `views/<id>.json`, at most 16, each `{ "title": string (1–80), "entry": "<file>.html"
  (inside `views/`), "tools": [pattern, …] (1–16), "capabilities"?: [...] }`, validated at runtime
  ("Declared capabilities" below). A pattern is an exact
  tool name or a prefix ending in `*` (for example `mcp__weather__*` or `ext__charts__plot`); `*`
  alone is refused. An invalid file is listed with its error and not offered.
- **A view shows only its own plugin's tools.** Every pattern must lie inside one of the plugin's
  own tool prefixes: `ext__<name>__` for each extension in the installed plugin's `extensions/`
  folder, and `mcp__<server>__` for each MCP server the installed plugin (found by its unique id,
  never by name) provides **and that actually runs as the plugin's server** (the server name made
  model-visible as the MCP tool names are: characters outside `[A-Za-z0-9_-]` become `_`). A plugin
  server name that the user's own MCP configuration (user, every project configuration the CLI
  reads from the repository root down to the workspace, and environment variables, loaded with the
  same loader), a built-in server
  (`BUILT_IN_MCP_SERVER_NAMES`) or another enabled plugin also defines is not the plugin's: the
  user's or the other definition wins at run time. Names are compared in their model-visible form
  (characters outside `[A-Za-z0-9_-]` become `_`, runs of `_` collapse), because that is what the
  tool names carry: `weather.api` and `weather_api` collide, so a plugin declaring `github` never matches the
  user's own `github` server. When the Host cannot read the user's MCP configuration, no MCP
  pattern counts as the plugin's (fail closed). A pattern such as `Bash`, `B*`, `mcp__*` or another plugin's server is refused and the
  view is listed with the error "A view can only show its own plugin's tools (<pattern>)." and not
  offered.

## File viewers

A plugin can register a **viewer** for file types: opening such a file offers the plugin's own
interactive view of it (a CSV grid, a log explorer, a diagram renderer).

- **Files**: `viewers/<id>.json`, at most 16, each `{ "title": string (1–80), "entry": "<file>.html"
  (inside `viewers/`), "extensions": [".csv", …] (1–16 lowercase extensions of `.` and 1–16 letters
  or digits), "capabilities"?: [...] }`, validated at runtime like views. An invalid file is listed
  with its error and not offered. Listed by `listPluginSurfaces` as `kind: "viewer"` with
  `extensions`.
- **Offer, never automatic**: the file preview (`PreviewPane`) of a file in a **local** workspace
  shows **Open with <title>** for each enabled plugin viewer whose extensions include the file's
  extension (case-insensitive, at most three buttons). Nothing opens by itself. Remote workspaces
  offer none (the same rule as panels and views).
- **What the viewer gets**: the renderer reads the file through the workspace's file service (the
  same read the preview uses: text only, at most 1 MiB; a larger or binary file is refused with a
  message and nothing opens), passes every line through the shared secret redaction
  (`redactSecretText`), and opens a side-pane tab of the task (artifact target `plugin-surface`,
  `surfaceKind: "viewer"`). The page receives `ui/notifications/tool-input` with `{ fileName,
  extension }` — the **base name only, never a path** — and `ui/notifications/tool-result` with the
  redacted text as one text content block. It gets nothing else: no path, no workspace, no other
  file. The tab says "Runs in a sandbox without network or file access. It sees this file's name and
  text with secrets removed." followed by what it declared (for the default: "It can only keep its
  own data.").
- **Same sandbox and bridge**: everything in "Security model" above applies unchanged (the MCP Apps
  sandbox, `orvlet-artifact://` origin, no network, the bridge's rate limits, storage and database
  tool calls only, declared capabilities, link opening asks first). A viewer never writes the file; editing
  stays in Orvlet's editor.

## Declared capabilities

Every panel, view and viewer runs with the host-mediated actions its plugin **declared** for it and
nothing else. Without any declaration the page can still read the data Orvlet hands to it (a view's
tool input and result, a viewer's file) and use the bridge's own protocol messages
(`ui/initialize`, `ui/notifications/*`, `ping`, `ui/request-display-mode`, bounded logging and
`resources/read` of its own page only). Everything that reaches outside the page is an action
Orvlet performs on the page's behalf, and each must be declared:

| Capability | What the page may send | How Orvlet mediates it |
| --- | --- | --- |
| `storage` | `tools/call` with the four `orvlet_storage_*` names ("Bridge methods") | The owning Host reads and writes the plugin's own storage file. The renderer names the plugin and the surface; the page never does. |
| `database` | `tools/call` with `orvlet_db_exec` and `orvlet_db_query` ("Bridge methods") | The owning Host checks the statement and runs it on the plugin's own SQLite database in a separate helper process that it stops after 5 seconds ("Plugin database"). The renderer names the plugin and the surface; the page never does. |
| `open-links` | `ui/open-link { url }` | `http`/`https` without credentials only. Every link asks first ("Open link from a plugin?", naming the plugin and the URL) and opens in the default browser only after **Open link**. |
| `suggest-messages` | `ui/message { role: "user", content }` | Shown under the tab header as a suggested message with **Copy message**, **Open as task draft** and **Dismiss**. Orvlet never sends it. **Open as task draft** opens a new task in the same local workspace with the text in its composer (the suggested-task request with `submit: false`); the user reviews, edits and sends it. |

- **Where.** A panel declares its capabilities in an optional `panels/<id>.json` next to its HTML:
  `{ "capabilities": [ ... ] }` (strict object, at most 16 KiB). A view or viewer declares them with
  an optional `capabilities` field in its `views/<id>.json` or `viewers/<id>.json`. The list holds
  0–4 distinct names from the table and is validated at runtime. The canonical order is the
  table's: `storage`, `database`, `open-links`, `suggest-messages`.
- **Default.** A surface without a declaration has `storage` only. Earlier versions let every
  surface also ask to open links and suggest messages; such a surface now declares `open-links` or
  `suggest-messages`. A surface that wants the plugin database declares `database`.
- **Nothing else can be declared.** An unknown name — for example `network`, `tools`, `files`,
  `ipc`, `sql` or `node` — or a repeated one makes the declaration invalid: the surface is listed
  with the error "panels/<id>.json is invalid: A plugin surface can declare only storage, database,
  open-links and suggest-messages." (or the view or viewer file name) and is not offered or opened. Network
  access, Node, Orvlet IPC, files, credentials, models, approvals and every other tool stay
  unavailable to every surface; the sandbox enforces that independently of any declaration.
- **Who decides.** The Host that owns the workspace reads the declaration together with the HTML:
  `readPluginSurface` returns both from the same files in the same call. The renderer validates the
  list at runtime and fails closed (no action at all) when it is missing or invalid; nothing stored
  in a side-pane tab grants a capability. The Host checks `storage` again on every storage
  operation: `pluginStorage` names the surface (`surface: { kind, id }`), and the Host refuses the
  operation ("This plugin surface did not declare storage.") unless that surface of the enabled
  plugin is offered and declares `storage`. `pluginDatabase` does the same for `database` ("This
  plugin surface did not declare database.").
- **Bridge.** `ui/initialize` announces only the declared actions in `hostCapabilities`
  (`serverTools` with `storage` or `database`, `openLinks` with `open-links`; `serverResources` and
  `logging` always). An undeclared `tools/call`, `ui/open-link` or `ui/message` is answered with
  JSON-RPC error `-32006` "The plugin did not declare <capability> for this surface." before
  anything is shown, asked, opened, stored or run: a `tools/call` needs `storage` or `database`, an
  `orvlet_storage_*` name needs `storage` and an `orvlet_db_*` name needs `database`. MCP Apps that
  are not plugin surfaces are unchanged.
- **Header.** The tab header states what the page can do after the sandbox sentence: "It can only
  keep its own data." for the default (and for `database`, with or without `storage`), for example
  "It can only keep its own data, ask to open links and suggest messages." for all of them, and "It
  cannot keep data, open links or suggest messages." when it declared none.

## Host API

`IPluginManagementService` on the Host that owns the workspace (plugin roots are that host's):

- `listPluginSurfaces({ workspacePath, workspaceIdentity? })` → `{ surfaces: [{ pluginId, pluginName,
  kind: "panel" | "view" | "viewer", id, title, tools?: string[], extensions?: string[],
  capabilities?: string[], error? }] }`; `capabilities` (the resolved declaration, in the table's
  order) is set on every surface without an error.
- `readPluginSurface({ workspacePath, workspaceIdentity?, pluginId, kind, id })` → `{ html,
  capabilities }`; refused for a plugin that is not enabled, an unknown surface, an invalid
  declaration or a file outside the plugin.
- `pluginStorage({ workspacePath, workspaceIdentity?, pluginId, surface: { kind, id }, request: { op,
  key?, value?, prefix? } })` with `op` one of `get`, `set`, `delete`, `list` (runtime-validated);
  refused unless that surface of the enabled plugin is offered and declares `storage`. One JSON file per plugin under
  `<orvlet data root>/plugin-storage/v1/<sha256(pluginId) prefix>.json` (mode 0600, atomic writes,
  serialized per file), at most 1,000 keys of 1–200 characters and 1 MiB in total; values are JSON.
  The storage of a plugin is readable only through that plugin's surfaces: the renderer passes the
  plugin id of the surface it opened, never an id the page supplies. Uninstalling a plugin does not
  delete its storage file; Delete All Data does.
- `pluginDatabase({ workspacePath, workspaceIdentity?, pluginId, surface: { kind, id }, request: { op:
  "exec" | "query", sql, params? } })` (runtime-validated) → `{ changes, lastInsertRowid }` for
  `exec`, `{ columns, rows, truncated }` for `query`; refused unless that surface of the enabled
  plugin is offered and declares `database` ("Plugin database").

### Persisted storage validation

The owning Host reads at most 1 MiB plus one sentinel byte from a plugin storage file before
parsing it. A missing file means an empty store. Existing files must contain a version-1 object
with a non-array `entries` object, at most 1,000 keys, and keys satisfying the same runtime schema
as storage requests. Malformed JSON, invalid shapes or keys, and capacity violations report a
readable error for every operation, including writes. They never replace or trim the existing
file. Valid version-1 stores retain their current format and values; no migration or alternate
storage owner is introduced. The existing per-file lock still serializes mutations.

## Plugin database

Each plugin has one SQLite database of its own. Its surfaces that declare `database` (through the
Host) and its own extensions (`orvlet.database`, `specs/extensions.md`) use it; nothing else does.
Typical use: a route of the plugin's extension stores what a local program posted, a tool of the
extension reads it, and a panel shows it.

- **File.** `<orvlet data root>/plugin-storage/v1/<sha256(pluginId) prefix>.sqlite`, next to the
  storage file, in the 0700 folder. Orvlet creates the file with mode 0600 before SQLite opens it
  (SQLite gives its journal the same mode) and narrows a wider mode back to 0600. The database
  keeps the default rollback journal; SQLite's file locking orders every connection (a busy
  database waits at most 2 seconds, then the statement fails with SQLite's message). Uninstalling a
  plugin keeps the file; Delete All Data removes it (it is inside the data folder).
- **Requests.** `{ op: "exec" | "query", sql, params? }`, runtime-validated
  (`pluginDatabaseRequestSchema`, `packages/shared/src/plugin-database.ts`):
  - `sql`: one statement of at most 16,384 characters whose first keyword (after spaces and
    comments) is `SELECT`, `VALUES`, `WITH`, `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, `CREATE`,
    `DROP` or `ALTER`. Anything else — `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `BEGIN`, `COMMIT`,
    `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `ANALYZE`, `REINDEX`, `EXPLAIN` — is refused ("A plugin
    database runs only SELECT, VALUES, WITH, INSERT, REPLACE, UPDATE, DELETE, CREATE, DROP and ALTER
    statements."). A second statement after the first, found by SQLite itself after it compiled the
    first, is refused ("Run one statement at a time."); a trailing `;`, spaces and comments are
    allowed. Every statement commits on its own; there are no transactions across calls.
  - `params`: an array of at most 100 values (for `?` and `?NNN`) or an object of at most 100 names
    (for `:name`, `@name` and `$name`, given with or without the prefix). Values are strings, finite
    numbers, `true`/`false` (stored as 1 and 0) or `null`. SQL and string values together are at
    most 1,048,576 characters.
- **Results.** `exec` → `{ changes, lastInsertRowid }`. `query` → `{ columns: string[], rows:
  object[], truncated }`: at most 1,000 rows (`truncated: true` when there were more) and 1 MiB of
  JSON; a larger result is refused ("The result is larger than 1 MiB."). A row is an object keyed by
  column name (give columns distinct names with `AS`); a BLOB comes back as base64 text; an integer
  outside ±2^53 is refused with SQLite's message.
- **What SQLite may do.** Extension loading stays off, so `load_extension()` is "not authorized".
  `trusted_schema` is off and foreign keys are on. The database is at most 32 MiB
  (`max_page_count`, which a page cannot change because `PRAGMA` is refused); beyond that SQLite
  reports "database or disk is full". No statement can name another file (`ATTACH` and
  `VACUUM INTO` are refused), so a page reaches only its own plugin's database.
- **Surfaces: the Host and its helper process.** The renderer never touches the file. The Host
  that owns the workspace checks the surface's declaration, validates the request and the
  statement's first keyword, and hands the statement to one helper process per Host: Orvlet's own
  Node runtime (`process.execPath`, as Node under Electron) started with a minimal environment
  (only `TMPDIR` and, under Electron, `ELECTRON_RUN_AS_NODE`), reading one request at a time from
  its stdin. It opens
  the plugin's file, applies the settings above, checks the statement count, runs the statement,
  closes the file and answers on stdout; the Host validates every answer at runtime. The Host stops
  the helper (SIGKILL) when a statement runs longer than 5 seconds ("The plugin database statement
  took longer than 5 seconds and was stopped."), so an endless query never blocks the Host;
  SQLite rolls an interrupted write back the next time the file opens. Statements are admitted and
  run in the order they were made. At most 32 statements wait for the helper ("The plugin database
  is busy. Try again."), so a statement made while 32 already wait is the one refused. The helper caps SQLite's memory at
  256 MiB, exits 30 seconds after its last statement or when the Host closes its stdin, and is
  started again on the next statement.
- **Extensions: the agent's helper process.** `orvlet.database` runs the same checks on the same
  file in the same kind of helper process, started by the agent process that loaded the extension
  (one per agent process, with the same limits and the 5-second stop), so a statement never blocks
  the agent. The agent resolves the data folder as the Host does: `$ORVLET_DATA_BASE_DIR`, which
  the desktop passes to the Host and the agent when the data folder is not the home folder, else
  `$HOME`, else the account's home. An agent built as a single executable (`node:sea`) cannot start
  the helper; it runs the statement in its own process with the same rules but without the stop and
  the memory cap (an extension is code the user chose to run with the user's rights). User and
  project extensions have no plugin database ("Only extensions from a plugin have a plugin
  database.").
- **Remote tasks.** As for storage: a remote workspace's surfaces are not offered, and an extension
  of a remote workspace uses the database on the computer that runs it.

## Bridge methods for plugin surfaces

The page uses the MCP Apps protocol (`ui/initialize`, `tools/call`, `ui/open-link`, …). For a
surface that declares `storage`, `tools/call` with these names is answered by the renderer through
`pluginStorage` for the surface's own plugin and surface:

| Tool name | Arguments | Result (`structuredContent`) |
| --- | --- | --- |
| `orvlet_storage_get` | `{ key }` | `{ found, value? }` |
| `orvlet_storage_set` | `{ key, value }` | `{ ok: true }` |
| `orvlet_storage_delete` | `{ key }` | `{ deleted }` |
| `orvlet_storage_list` | `{ prefix? }` | `{ keys }` |

For a surface that declares `database`, these names are answered through `pluginDatabase`
("Plugin database"):

| Tool name | Arguments | Result (`structuredContent`) |
| --- | --- | --- |
| `orvlet_db_exec` | `{ sql, params? }` | `{ changes, lastInsertRowid }` |
| `orvlet_db_query` | `{ sql, params? }` | `{ columns, rows, truncated }` |

Every other name is refused ("Plugin views can only use their plugin's storage and database."). A
`tools/call` without `storage` or `database` is refused with `-32006`, and so is a storage name
without `storage` or a database name without `database`. A refused statement or a failed one is an
error result (`isError`) with the message. The bridge's rate limits apply (60 messages per 10 s, 20
tool calls per minute, one tool call at a time). `ui/open-link` needs `open-links` and `ui/message`
needs `suggest-messages` ("Declared capabilities").

## Interface

- **Panels**: `/panel` in the desktop composer lists `/panel <plugin>:<id>` for each panel of an
  enabled plugin; choosing one opens it as a side-pane tab of the task (artifact target
  `plugin-surface`, one tab per plugin and panel). The tab header names the plugin and says "Runs
  in a sandbox without network or file access." followed by what the panel declared (for the
  default: "It can only keep its own data.").
- **Views**: a tool row whose tool name matches a view's pattern shows **Open in <view title>**,
  which opens the view with that call's input and result (the same data an MCP App gets:
  `ui/notifications/tool-input` and `tool-result`). Nothing opens automatically. Before the data
  reaches the page, every string in the input and the result text go through the shared secret
  redaction (`redactSecretText`: authorization headers, bearer tokens, `key=value` secrets, private
  keys, credentials in URLs, token shapes, home-folder paths). The view tab says "Runs in a sandbox
  without network or file access. It sees this call's input and result with secrets removed."
  followed by what the view declared.
- **Remote tasks.** Plugin files and plugin storage belong to the Host that owns the workspace. For
  a task on another computer (a remote workspace session) this version offers no panels or views:
  `/panel` lists nothing, tool rows show no **Open in …**, and a tab restored for such a task shows
  "Plugin panels and views are not available for tasks on another computer." The local Host's
  plugins and storage are never used for a remote task.

## Lifecycle

- **Open and reopen.** Opening a surface that already has a tab shows that tab and loads the page
  again; every load reads the HTML and the declaration from the owning Host again. A tab restored
  with the window does the same, so a plugin that was turned off or removed meanwhile shows "This
  plugin is not enabled." instead of the page.
- **Plugin changes while a tab is open.** The renderer owns a window event
  (`orvlet:plugin-surfaces-changed`) that Settings → Plugins fires after every successful install,
  update, restore, uninstall, enable or disable and configuration change of this window. On it, and
  when the window gains focus (at most once every 5 s per tab), every open plugin tab asks the Host
  for the workspace's surfaces again (`listPluginSurfaces`) and the shared listing used by `/panel`,
  **Open in …** and **Open with …** is read again:
  - no surface of the plugin is listed (turned off, uninstalled, missing) → the page is closed
    (`ui/resource-teardown`, webview removed) and the tab shows "This plugin is not enabled.";
  - the plugin is listed but this surface is gone or now invalid → the page is closed and the tab
    shows its error, or "This plugin no longer offers this surface.";
  - the declared capabilities changed → the page loads again with the new declaration;
  - a tab closed this way, or whose load failed, loads again once the surface is offered again;
  - a listing that fails leaves the page as it is (the Host still checks every storage operation).
  The change is counted by the window even while no listing or tab is mounted (for example while
  the plugin store or Settings replaces the task view), so a listing mounted afterwards never reuses
  one read before the change: a plugin installed in the store is offered by `/panel` as soon as the
  task view is back.
  Only the tab's own state changes; nothing is written to plugin storage or settings. A change made
  elsewhere (another window, the CLI, an agent's plugin tool) is found on the next window focus or
  load; until then the Host already refuses storage for a plugin that is not enabled.
- **Close.** Closing the tab sends `ui/resource-teardown` and removes the webview, which destroys
  the guest page; nothing keeps running for it.
- **Keyboard focus.** A panel's page is reached with Tab from its tab and left with Tab and
  Shift+Tab like any other part of the window. Focus never stays on a removed page: closing a side
  pane tab with Delete moves focus to the next tab (else the previous one, else the task's composer),
  and a page closed by a re-check while it had focus hands focus to the tab's message ("This plugin
  is not enabled." or the surface's error). Focus that is elsewhere is left where it is.
- **Removal.** Uninstalling a plugin keeps its storage file and its database (Delete All Data
  removes them), so a reinstalled plugin finds its data again.

## HTTP routes

A plugin's extension (`specs/extensions.md`, agent process) can answer HTTP requests from programs on
this computer, for example a local companion app posting data into the plugin.

- **Registration**: `orvlet.registerRoute({ method: "GET" | "POST", path, handler, maxBodyBytes? })`
  while the extension loads. Only extensions from a plugin may register routes (a user or project
  extension gets an error). `path` is `/` followed by 1–100 of `a-z 0-9 / _ . -`, without `..` or
  `//`; at most 16 routes per plugin; a method and path pair is registered once.
- **Listener**: one per plugin and task, on `127.0.0.1` only, on a port the kernel chooses, started
  after the task's extensions loaded and closed when the task's extensions are disposed. Never on
  another interface.
- **Authentication**: every request needs `Authorization: Bearer <token>`, a random 32-byte token per
  plugin and task, compared in constant time (401 otherwise). A request with an `Origin` header
  (any web page) or a `Host` other than `127.0.0.1:<port>` (DNS rebinding) is refused with 403.
- **Discovery**: the URL and token are written to
  `{home}/.orvlet/v2/run/plugin-routes/<plugin key>/<task key>.json` (folder 0700, file 0600,
  `{ version: 1, pluginId, url, token, routes: [{ method, path }] }`, keys are hex SHA-256 prefixes)
  and removed with the listener. Only programs of this user can read it.
- **Limits**: request body at most 256 KiB (a route may raise it to 1 MiB with `maxBodyBytes`; 413
  beyond) and received within 10 s (408 otherwise), response body at most 1 MiB (500 beyond), 10 s
  per request (504), at most 4 requests of a plugin at once (429; a request whose handler timed out
  keeps its slot until the handler really finishes, because an extension function cannot be
  killed; a request that ends before its handler starts, or whose call returns early, frees its slot
  at once), at most 16 routes per plugin across all its extensions, an unknown path 404, another
  method 405. The handler runs through the
  extension's guarded call (its errors are recorded for Settings → Extensions and answered 500).
- **What a handler gets**: `{ method, path, query: { [name]: string }, contentType?, body }` (the
  body as UTF-8 text) and nothing else: no task, session, model, tool, approval, credential or
  storage access comes with it, and it cannot start a turn. It returns `{ status?, contentType?,
  body? }` (status 200–599, default 200; a non-string body is sent as JSON); only `Content-Type` and
  `Content-Length` headers are sent. The route API grants nothing beyond what the extension already
  is: extension code runs with the user's rights (`specs/extensions.md`). Like any code of the
  extension, a handler may use the plugin's database through `orvlet.database` ("Plugin
  database"); that is how a route hands data to the plugin's panels.
- **In Settings.** Settings → Extensions lists the routes a plugin extension registers under the
  extension ("HTTP routes on 127.0.0.1 (token required): GET /status, POST /notes"), read with the
  rest of the listing (`routes` in `extensions/list`, optional for older hosts). The address and
  token are never shown there; programs read them from the discovery file.
- Verification: `apps/orvlet-cli/packages/bootstrap/test/plugin-routes.test.ts` (a plugin extension
  answers GET and POST on 127.0.0.1; wrong or missing token, `Origin`, foreign `Host`, oversize body,
  unknown path and wrong method refused; timeouts; a user extension cannot register routes; the
  discovery file is private and removed on dispose).

## Compaction and model providers from extensions

Both hooks are registered only by extensions (user, trusted-and-enabled project, or plugin) while
they load; never by a page, a panel, a view or an MCP server. A plugin provides them through an
extension in its `extensions/` folder.

- **Custom compaction**: `orvlet.registerCompactionProvider(name, handler)`, used for the task's
  context compaction with the normal summary model as the fallback
  ([`specs/extensions-custom-compaction.md`](extensions-custom-compaction.md)).
- **Model providers**: `orvlet.registerModelProvider({ id, title, models, stream })`, off until the
  user allows each provider in Settings → Extensions (pinned to the extension's source hash), then
  offered in the task's model picker with the badge "From extension <id>"; only the task's own agent
  steps and compactions run on it, its replies are validated event by event and its tool calls go
  through the executor like any model's
  ([`specs/extensions-model-providers.md`](extensions-model-providers.md)).

## Verification

- `packages/services/test/pluginSurfaces.test.ts`: discovery of panels and views (titles, ids,
  limits, invalid view files), containment (a link leaving the plugin), only enabled plugins, HTML
  size limit, storage (round trip, key and size limits, per-plugin isolation, mode 0600).
- File viewers: `packages/services/test/pluginSurfaces.test.ts` lists viewers (extensions, invalid
  files, containment) and reads their HTML; `packages/ui/test/pluginSurfaces.test.ts` matches files to
  viewers (case, other extensions, errors, remote tasks) and builds the viewer data (base name only,
  secrets removed, size limit).
- `packages/ui/test/pluginSurfaces.test.ts`: tool pattern matching, a view limited to its own
  plugin's tools, redaction of the view data, no surfaces for a remote task, the storage bridge
  (only the four names, the surface's own plugin id, anything else refused), the `/panel` command
  list.
- Declared capabilities and lifecycle (row 1507):
  `packages/services/test/pluginSurfaceCapabilitiesRow1507.test.ts` (default `storage`, canonical
  order, `network`/`tools`/`ipc`/`node`/`files`/`credentials`, repeated names, extra fields, non-JSON,
  oversized and escaping declarations refused and not opened, `readPluginSurface` returns the
  declaration with the HTML, the Host refuses storage for every surface that did not declare it or
  is not offered, and a synthetic panel installed, opened, reopened through a restarted Host,
  narrowed by an update, turned off, removed and reinstalled with its storage kept);
  `packages/ui/test/pluginSurfaceCapabilitiesRow1507.test.ts` (runtime validation fails closed, the
  bridge announces and performs only declared actions and refuses the rest with `-32006` before any
  confirmation, link, suggestion or storage call, no method exists for network, model, download or
  context access, MCP Apps unchanged, the header sentences, close/reload decisions after a plugin
  change, and Settings operations firing the change event only on success);
  `packages/ui/test/pluginSurfaceViewLifecycleRow1507.test.tsx` (the real `PluginSurfaceView` and
  `McpAppFrame` in JSDOM with a fake Host and platform: declared and undeclared bridge actions,
  storage named by the tab's plugin and surface, the suggestion's focusable **Copy message**, **Open
  as task draft** and **Dismiss** with a `submit: false` draft, the page closed with
  `ui/resource-teardown` delivered before its webview is removed when the plugin is turned off,
  reloaded when it is turned on again or its declaration changes, kept when nothing changed, and
  torn down when the tab closes);
  `tests/plugin-surface-sandbox-row1507.test.ts` (a plugin panel mount: its own opaque origin per
  plugin and surface, the CSP without network, frames, workers or forms, the partition cancelling
  loopback, web, socket and CDN requests, only Main's bridge preload with Node off and the
  renderer's preload stripped, and the IPC gate refusing the panel's guest).
- Plugin database and the composed host API (row 340):
  `packages/services/test/pluginDatabaseRow340.test.ts` (statement rules: one allowed statement,
  `ATTACH`/`PRAGMA`/`VACUUM INTO`/transactions and a second statement refused, `load_extension()`
  not authorized; params and results; the 1,000-row and 1 MiB limits; the 32 MiB file limit with
  the failed write rolled back; the file 0600 (narrowed back after it was widened) in a 0700
  folder; the extensions' in-process engine on the same file with the same rules; an endless query
  stopped after the time limit while the Host's event loop keeps running, the queue limit, and the
  next statement answered by a new helper; persistence through a new helper; the Host refusing a
  surface that did not declare `database`, an unknown surface, a disabled plugin and another
  plugin's file); `packages/ui/test/pluginDatabaseBridgeRow340.test.tsx` (the bridge routes the two
  database names to the tab's plugin and surface, refuses them with `-32006` without `database` and
  storage names without `storage`, refused statements and smuggled plugin ids never reach the Host,
  the header sentence, the routes line in Settings → Extensions, and the real `PluginSurfaceView` in
  JSDOM sending a panel's query to the Host for its own plugin and surface);
  `apps/orvlet-cli/packages/bootstrap/test/plugin-database-row340.test.ts` (`orvlet.database` for a
  plugin extension, refused for a user extension, the same file the Host uses, a route that stores
  a posted note, an endless statement stopped by the agent's helper after 5 seconds while the agent
  keeps running, and `routes` in `extensions/list`); `tests/plugin-host-api-row340.test.ts` (one
  synthetic plugin with a counter panel, a view for its extension tool and a route: the counter and
  a database row persist through a restarted Host, the view is offered for the extension tool and
  gets its redacted result, and the route answers on 127.0.0.1 only with its token and writes a row
  the panel then reads through the Host).
- Real app run (row 340, 2026-10-13, source desktop build at ad1e5316, isolated profile, `lane.sh app`): 
  `ORVLET_RUN_HOST_API_340_ELECTRON=1 pnpm exec tsx --test tests/plugin-host-api-row340-electron.test.ts`
  PASSES (1/1, 4 checks in the receipt). The first attempts failed in the harness, not in the product:
  the tool row sits in the turn's collapsed "Activity & checks" section, which the acceptance now
  opens with a user click before it clicks "Open in Notes view"; failure diagnostics were added.
  Not run: the row 1507 panel run (`tests/plugin-panel-row1507-electron.test.ts`), packaged build.
- Real app (isolated profile): a test plugin with a panel that stores a counter, and a view for an
  extension tool (`tests/plugin-host-api-row340-electron.test.ts` scripts it for row 340: the
  counter persists across an app restart, the view renders the tool result, and the route answers
  on loopback with its token and its row appears in the panel); for row 1507 also open, reopen, turn off, remove and reinstall the panel with the
  tab open (the tab closes and reopens as described in "Lifecycle"), check that undeclared
  `ui/open-link` and `ui/message` show nothing, and check keyboard focus moves into and out of the
  panel's webview and the suggestion's buttons.
  `tests/plugin-panel-row1507-electron.test.ts` (opt-in, `ORVLET_RUN_PANEL_1507_ELECTRON=1`) scripts
  the row 1507 run with the reviewed synthetic plugin `tests/fixtures/plugin-panel-row1507`: install
  through the plugin store's content review, `/panel`, Node/IPC/network probes inside the real
  sandbox, undeclared actions, keyboard-only use, reopen, Delete close, a re-check with focus inside
  the page, turn off and on in Settings → Plugins, uninstall and reinstall with the tab open, and an
  app restart. `packages/ui/test/pluginSurfaceFocusRow1507.test.tsx` covers the focus hand-off and
  the listing re-read after a change made while no listing was mounted.
