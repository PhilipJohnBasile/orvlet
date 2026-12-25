# Browser WebMCP access

Orvlet can discover and invoke WebMCP tools exposed by the active browser page through the existing
`BrowserControlPort` tab. The browser client remains the caller: `Tab.webmcp.listTools()` uses the
page's `document.modelContext.getTools()` API (with the deprecated `navigator.modelContext`
compatibility surface), and `Tab.webmcp.executeTool(name, input)` looks up the named registration
again in the current document before invoking `executeTool`.

## Ownership and boundaries

- The active page owns its registrations and callbacks. Orvlet does not copy tools into another
  registry, persist them, or keep descriptors across a navigation.
- Both calls use the existing page-evaluation command on the selected tab. They do not add a Main
  IPC route, a browser extension permission, a network service, or an alternate browser backend.
- Discovery and execution happen within the task's `mcp__node_repl__js` call. Existing permission
  modes and approvals apply. A per-site grant does not auto-approve WebMCP: the static analyzer does
  not classify the new API as a browser-only read, and invoking a page tool may change accounts or
  submit information.
- Names, titles, descriptions, schemas, and results originate on the page and are untrusted. The
  adapter returns only bounded JSON metadata, never the page's `Window` or callback objects. A call
  resolves the tool by name from the live registry immediately before executing it, so a stale
  descriptor is not reused.
- The adapter does not read, import, export, or store browser passwords. Browser password entry and
  credential storage remain under the user's browser and password-manager controls.

## Failure and limits

- If neither supported `document.modelContext` nor the deprecated
  `navigator.modelContext` interface is available, discovery returns `supported: false` and no
  tools; execution fails with an explicit unavailable message.
- If the page does not currently register the requested name, execution fails without calling a
  different tool. A site-side rejection or malformed result is reported as a generic failure; page
  exception text is not copied into Orvlet diagnostics.
- Discovery is limited to 50 tools and 32,000 serialized characters. Tool descriptions, titles and
  input schemas have per-field limits. Execution input and returned text are bounded, and execution
  has a finite deadline. WebMCP availability depends on the active browser engine and page security
  policy; Orvlet does not silently enable experimental browser flags.
- The browser command timeout ends Orvlet's wait. A page callback that ignores WebMCP's abort signal
  may continue running in the page; the adapter does not claim that a timeout rolls back a site-side
  action.

Focused behavior coverage: `tests/browser-client-webmcp-row973.test.ts` exercises unsupported
pages, live discovery, metadata bounds, current-name lookup, execution output bounds and rejection
handling with a recording page evaluator. It does not claim Electron/WebMCP engine support; that
requires a separate real-browser acceptance run against a WebMCP-enabled page.

## Registered schema representation

Discovery accepts a RegisteredTool schema as either JSON text or an object. JSON text is parsed directly; an object is serialized once. Only a bounded plain-object schema is returned. Malformed, primitive, null, array, circular and oversized values carry an explicit omission reason. Page window/origin references are never exposed, and registration metadata never authorizes invocation.

## Admission route (2026-10-18)

A `mcp__node_repl__js` cell must pass the private-path proof (`inspectBrowserPrivatePathCell`,
`apps/orvlet-cli/packages/core/src/permission/browser-site-cell.ts`) before it is admitted at all;
`webmcp`, `listTools`, `executeTool` and the result fields `tools`, `supported` and `result` were
unknown members there, so every WebMCP cell was refused as an unprovable path. They are now allowed
in that proof only (`PRIVATE_PATH_ONLY_MEMBERS`), so a WebMCP cell reaches the normal node_repl
approval. They stay off the per-site allowlist: `analyzeBrowserSiteCell` still marks such a cell
ineligible for a site grant. Real-app acceptance
(`tests/fixtures/browser-management-electron.row973-1376.mjs`) runs discovery and execution against
a loopback page whose own script provides `document.modelContext` (Electron 41 / Chromium 146 does
not enable WebMCP by default and Orvlet does not turn on experimental flags), so it proves Orvlet's
route, not engine support.
