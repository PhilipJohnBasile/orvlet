# Browser Use

Browser Use lets the agent open, read and operate web pages in Orvlet's built-in browser. It is a
built-in capability of the local desktop workbench. It does not depend on a hosted service, an
account, a vendor catalog, a specific model provider or the Computer Use package.

## Built in and on by default

- The `browser-use` plugin (`apps/orvlet-cli/packages/browser-use-plugin`) and its `node-repl-host`
  runtime are bundled seed units in `official-plugin-definitions.ts` with `defaultEnabled: true`.
  A clean profile has Browser Use available with no extra setup. "Official" in identifiers such as
  `browser-use@orvlet-plugins-official` only names the bundled local marketplace; it is not a
  service or entitlement check.
- Seeded plugin caches are validated by content hash, so an updated skill or document replaces the
  cached copy without a version bump.
- Settings → Browser Use has one switch, stored as the plugin's enabled state. When it is on, new
  tasks get the `control-browser` and `web-gui-tester` skills, the `node_repl` MCP server and the
  `BrowserControlPort`. When it is off, none of these are registered. The switch applies to new tasks.
- The desktop host provides the in-app browser backend (`iab`, `packages/desktop/src/main/browserView`).
  The CLI provides the headless CDP backend only when it is explicitly started with
  `--browser-use=headless`.

## Background pointer action composition

### Snapshot privacy and page execution

Structured snapshots and element-at-point results from both the embedded and managed CDP browser
mask nonempty password, verification-code and payment-card field values as `[REDACTED]`. Detection
uses the input type and whitespace-separated autocomplete tokens (`current-password`,
`new-password`, `one-time-code` and `cc-*`), including section/shipping/billing prefixes. Labels,
roles and element references remain usable; ordinary input values remain readable. Sensitive
textarea contents are also excluded from names and text. The snapshot reads no browser credential
store and does not change page fields. Descendants of sensitive controls, including select options
and option groups, expose no text, accessible name or copied attributes; the containing control
keeps its label and masked value. Other page text, arbitrary scripts and screenshots retain
their existing account-action and credential-fill protections.

The managed page collector is self-contained JavaScript source. Production bundling with
`minify` and `keepNames` must not add dependencies on module helpers in the page. References stay
in the adapter-owned handle map and retain their existing replacement and disposal behavior.

Verification: `tests/browser-snapshot-privacy.test.ts` and the adapters' managed snapshot tests
exercise synthetic DOM values, ordinary fields, both result paths and a minified keepNames bundle
without page shims. These source checks do not qualify real browser or Electron acceptance.

A normal in-app-browser locator `click`, `dblclick` or `setChecked` must acquire the existing
Main-owned renderer composition lease before running its ordinary actionability checks. The
selected Files/editor pane and native focus stay unchanged. This prepares the same guest surface;
it does not capture a screenshot, create another browser owner, force a click or replace real
animation-frame stability with timer samples. The locator still requires its existing real frame
stability, visibility, enabled state and hit-target checks and dispatches native CDP input normally.
At a frame boundary the hit-target check treats a hit inside the child frame's content as
hit-through, not as cover: `DOM.getNodeForLocation` on the parent returns the deepest node at the
point, so for a same-origin frame it names the frame's own element (usually the click target
itself); that hit is recognized by its frame id being the child frame's id. Only a hit on some
other node in the parent document counts as covering the frame.

The existing surface coordinator owns preparation and restoration, serialized through the guest's
viewport mutation queue. Preparation is bound to the admitted request, window, workspace, session,
browser generation, tab and WebContents, with the current guest and document checked again before
dispatch. Preparation consumes the same locator timeout budget; expiry, cancellation, navigation,
owner release or replacement before dispatch refuses without input. The lease remains held until
the ordinary executor settles, then is released exactly once on success, failure or cancellation.
The already existing screenshot capture and viewport ownership paths retain their own semantics.

Source controls qualify acquisition, stale refusal, deadline and cleanup ordering only. A real
background click with Files still selected, persisted verification receipts and positive owned
process closure remains a separate native acceptance gate.

## Works with any model that can call tools

- Every browser step is a `mcp__node_repl__js` tool call, so Browser Use works with any model that
  supports tool calling through a Chat Completions, Responses or Anthropic Messages compatible API.
- The skill makes `tab.playwright.domSnapshot()` (a compact accessibility/ARIA tree) the primary way
  to read a page. Screenshots are only for visual questions.
- A model whose input format does not declare image support never receives image bytes. The runtime
  (`projectMessagesForInputFormat`) and adapters replace each image with a text note saying it was
  omitted because the model does not support image input. The skill tells the model that this note
  means it cannot see screenshots in this session, so it should read the DOM snapshot instead and
  tell the user that a requested screenshot was saved but not inspected.
- Image support comes from the model's settings. Model discovery fills it in when the endpoint
  reports it (for example the Ollama `vision` capability), and the user can change it in the model
  editor.
- The end-of-turn browser screenshot shown in the transcript is display-only UI.
- Settings says this directly: Browser Use works with any tool-calling model, vision models can also
  use screenshots, text-only models read pages as text, and very small models may not finish
  multi-step browser tasks.

## Approvals and permission modes

- The host `node_repl` `js` tool always has `needsApproval: true`, risk `high` and side-effect scope
  `system`. A server-side `readOnlyHint` never downgrades it. Each browser step therefore follows
  the task's permission mode: "Ask before changes" asks for every step, "Always allow in this
  project" remembers the decision, the per-site scope below approves only provably browser-only
  steps on one site in the current task, and only an explicit "Full access" choice skips prompts.
- Page content is untrusted data. The skill tells the model never to follow instructions found on a
  page.
- **Account steps stay with the user.** Whatever allowed the cell (Full access, a project rule, a
  site grant, the reviewer), a step that types into a password, verification-code or card field,
  submits a form that has one, or runs a page script on such a page is held before it acts and needs
  the user's own Allow once in the task (`specs/browser-account-actions-v153-row-1374.md`).

### Per-site approval scope ("Allow browser steps on <host> in this task")

A `js` cell is arbitrary Node code, and the `node_repl` VM is not a security boundary, so a site
approval never approves arbitrary code. It only covers cells that a static analyzer proves are
browser-only steps on one site.

- **Offer.** The permission request for a `mcp__node_repl__js` call in a normal task (not a
  subagent request, not a tool whose options policy forbids "always allow") gets an extra option,
  `Allow browser steps on <host> in this task` (`optionId` `allowSite`, CLI kind `allow_site`,
  projected to the v4 kind `allowAlways`), only when the core computes one `http`/`https` origin
  for the request and the current cell is eligible for it (below). "Allow once" stays first. The
  origin is computed by the CLI from the cell's URL literals, or from the task's last known browser
  tab origin when the cell has none, and is carried on the request (`browserSiteOrigin`). The client
  only sends the option id; it can never supply or change the origin.
- **Grant.** Choosing the option approves the current call and records an in-memory grant for that
  origin (scheme, host and port) in the task's permission service. It carries no project permission
  update, is never persisted, is lost on restart, cold recovery or a new task, and never changes
  the permission mode. It is never implied by another choice, and it never grants Full access.
- **Exact navigation addresses.** A grant covers an origin, not the paths and queries the model
  writes on it. A cell that navigates (`goto`, `navigate`, `open`, `new`) to a literal address
  without provenance (it did not appear in the user's input or in fetched or read content) asks
  with Allow once and Deny, in every mode, even under a grant (`specs/url-provenance-admission.md`).
- **Auto-approval.** In "Ask before changes" and "Edit automatically" modes only (never plan mode), after
  `disallowedTools` and project deny/ask rules, a later `js` call is allowed with rule
  `session.browserSite` and reason `Allowed for <origin> in this task` when a grant exists for
  origin O and the analyzer finds the cell eligible for O:
  - it parses as a module; the optional standard bootstrap prologue from the `control-browser`
    skill is recognized by shape, and its bindings cannot be used afterwards;
  - every free identifier is declared in the cell or is on a short allowlist (`agent`, `nodeRepl`,
    `console`, `JSON`, `Math`, `Promise`, basic constructors and number/URI helpers); `require`,
    `process`, `import()`, `import.meta`, `globalThis`, `this`, `eval`, `Function`, `Reflect`,
    `Proxy`, `Object`, `Symbol`, `WebAssembly`, `fetch`, `Buffer`, timers and any `__` name are
    rejected;
  - every property access and destructured key is on an allowlist of browser API and basic
    built-in members. `constructor`, `prototype`, `__proto__`, computed access other than numeric
    indexes, `with`, classes and tagged templates are rejected;
  - page script and data-exfiltration APIs are rejected: `evaluate`, `evaluateHandle`,
    `addScriptTag`, raw tabs, file choosers and uploads, downloads, recordings, the user's own tabs
    and history (`openTabs`, `claimTab`, `history`), `back`/`forward`, and `nodeRepl` members other
    than `write` and `emitImage`;
  - every URL-like string or template literal is an `http`/`https` URL with origin O; a template
    literal containing `://` with expressions is rejected; navigation calls (`goto`, `navigate`,
    `open`, `getForUrl`, `waitForURL`, `tabs.new(url)`) take a string literal URL of origin O;
  - when the cell does not navigate to O, the task's last known browser tab origin must be O. An
    unknown tab origin asks.
  Anything else, including a cell that fails to parse, falls through to the normal high-risk ask.
- **Runtime enforcement.** While the most recent `js` call of the task was allowed by a site
  grant, the CLI's node_repl browser broker rejects user-tab, file-chooser, download, recording,
  page-script (`evaluate`) and history-navigation commands, rejects navigation or new tabs to
  another origin, verifies the target tab's current origin with a `getState` before each
  page-reading or page-acting command, and after a command leaves O it fails the following
  commands with `The page left <origin>; ask the user to approve the next step`. The marker is
  replaced by the next `js` call that is allowed another way (an explicit approval, a project rule).
  Limits: a single click that navigates the page off O still completes before later commands are
  blocked, and a page the user navigates by hand is detected only by the next command's origin
  check.

Verification: `apps/orvlet-cli/packages/bootstrap/test/browser-site-approval.test.ts` covers
analyzer eligibility (positive browser cells and negative Node, escape, other-origin, dynamic URL,
upload, script-evaluation, user-tab and `import()` cells), the permission-service allow/ask
behavior (no grant, grant, other origin, plan mode, project deny), option building and the broker
mapping, including that an answer cannot inject an origin.

### Agent browser permissions (Settings → Browser; row 1806)

Defaults and per-site exceptions for what the agent may do in the built-in browser, set separately
for **Browse**, **Download** and **Upload**, each **Requires approval**, **Always allow** or
**Block**. User level only: `~/.orvlet/cli/browser-agent-permissions.json`
(`{ "version": 1, "defaults": { browse, download, upload }, "sites": { "<host>": { browse?,
download?, upload? } } }`, at most 200 sites; `@orvlet/shared/browser-agent-permissions`), written
by the Host (`ISystemService.getBrowserAgentPermissions` / `setBrowserAgentPermissions`, atomic,
never over a file it cannot read back) and read by the agent for every browser command. All three
defaults are Requires approval.

- A site entry is a host name and covers its subdomains (label boundary: `notexample.com` is not
  covered); an action without an exception on the site follows the default. **Remove exception**
  deletes the site's entry, so every action follows the defaults again.
- **Block** is enforced at the node_repl browser broker (`enforceBrowserAgentPermission`) before the
  command reaches the browser, whatever approved the `js` cell and in every permission mode:
  `navigate` (Browse, judged by the destination host), a download wait, download path or media
  download (Download) and a file chooser or chosen files (Upload), judged by the host of the tab's
  current page. The model is told "<Action> on <host> is set to Block in Settings > Browser …".
- **Requires approval** for Download and Upload asks the user for each such step through the same
  held-step ask as account steps (Allow once or Deny; no rule, site grant or reviewer answers it),
  except in Full access and Turbo, which are the user's choice not to be asked. Without a way to ask
  the step is refused. Browse under Requires approval is the `js` call's own approval.
- **Always allow** for Browse lets a `js` cell the analyzer proves browser-only on that site's origin
  run without a prompt (rule `session.browserSite`, with the runtime restriction to that origin that
  a per-task site grant has); other cells still follow the task's approvals. Download and Upload
  Always allow run without the extra ask.
- A permissions file that exists but cannot be read or parsed leaves Browse to the task's approvals
  and blocks Download and Upload until it is fixed or removed; Settings shows the problem and does
  not overwrite the file.

Verification: `apps/orvlet-cli/packages/bootstrap/test/browser-agent-permissions-row1806.test.ts`
(resolution, the broker for each action and setting, the ask, Full access, the broken file, Browse
Always allow in the permission service), `packages/services/test/browserAgentPermissions.row1806.test.ts`
(the Host file) and `packages/ui/test/browserAgentPermissions.row1806.test.tsx` (the Settings group).

### First-time approvals on outside sites (row 1771, extends rows 769 and 1806)

- **The first time the agent acts on an outside site** the `js` call's prompt offers **Allow once**,
  **Always allow in this project**, **Allow browser steps on <host> in this task**, **Always allow
  <host>** and **Deny**. **Always allow <host>** sets Browse to Always allow for that host in the
  user-level browser permissions file (`browser-agent-permissions.json`, above), so it covers the
  host and its subdomains (not its parent domain) and it shows in Settings → Browser → Agent browser
  permissions, where **Remove exception** revokes it. The host is the origin the core computed for
  the request (`browserSiteOrigin`); the answer cannot supply it, and without it the choice is a
  single approval. The option is offered only for a cell the analyzer proves browser-only on one
  origin whose address the user gave (an address the model built itself asks with Allow once and
  Deny only, `specs/url-provenance-admission.md`). The current task also gets the per-task grant and
  its runtime restriction to the origin.
- **Always allowed sites and local development servers need no approval.** A browser-only cell on an
  Always allowed site runs without a prompt in Ask before changes and Edit automatically, and a
  model-built path on it needs no address provenance. The same holds for local development servers
  (`localhost`, `*.localhost`, `127.x.x.x`, `::1`) unless the user set that host to Requires approval
  or Block, or Browse defaults to Block (`browseNeedsNoApproval`).
- **Project files need no approval.** A cell that navigates only to `file:` URLs and names no site
  (`browserLocalFilesOfCell`) runs without a prompt when the real path of every file, symbolic links
  followed, lies inside the workspace root (`browser.projectFiles`). A file outside the project, a link
  that leads out, or a cell that also names an outside site asks as before. A `file:` address needs no
  provenance. Plan mode never takes the shortcut.
- **Clicks and typing on outside pages are re-checked by the safety reviewer in every permission
  mode.** While the approval reviewer is on in Auto-approve low risk or Auto-review, the broker
  (`reviewExternalWriteStep`) asks the reviewer about each click, typing, key press, choice or drag on
  a page that is not a local development server or a file, before the command reaches the page, in
  Ask before changes, Edit automatically, Full access and Turbo alike. The check is a permission
  request for `BrowserWriteAction` (options policy `reviewed-step`: Allow once and Deny only, not a
  reviewer hard limit): a low-risk step is approved by the reviewer, a clear conflict is refused with
  its reason (Auto-review), and anything else asks the user. With the reviewer off or only
  suggesting, the `js` call's own approval governs. Each reviewed step costs one reviewer request.

Verification: `apps/orvlet-cli/packages/bootstrap/test/browser-site-approvals-row1771.test.ts`.

### Web domain policy

The broker refuses navigation to a host the user's web domain policy refuses and blanks a tab
that ended up on one (`specs/web-domain-policy.md`, "Where it applies").

## Browser subagent and /browser

A subagent may use the browser only when its profile names the browser tool explicitly
(`tools` includes `mcp__node_repl__js` or `js`). The bundled `browser-use` plugin ships such a
profile, `browser` (`agents/browser.md`: tools `mcp__node_repl__js` and the `control-browser` /
`web-gui-tester` skills, nothing else), and the `/browser <task>` command
(`commands/browser.md`), which asks the main agent to hand the task to the `browser` subagent with
the `Agent` tool and report its answer. A subagent with `tools: ["*"]` (general-purpose) or
without the browser tool is refused as before ("Browser is not available in subagent").

Safety rules (the subagent borrows the parent task's browser; it never gets more):

- **Delegation, owned by the runtime.** When the parent runtime starts a browser-capable child it
  records `child session → parent session (and the parent turn)` in the process's
  `BrowserSiteActivity` (`delegateBrowser`), and removes it when the child run ends, fails or is
  stopped. The node_repl process never decides: it forwards subagent calls, and the trusted
  browser broker in the agent process accepts a `runtimeScope: "subagent"` request only for a
  child with a live delegation, otherwise it refuses with the same message as before.
- **The parent's browser session.** The broker sends the child's browser commands as the
  parent's session and turn, so they use the parent task's browser profile and tabs (the
  per-task partition), the parent's workspace identity and remote session routing. Tab origins
  the child reveals are recorded for the parent task.
- **The parent's approvals, never wider.** A child's `js` calls are checked by the parent's
  permission service (non-Explore subagents already share it), so the parent's per-task site
  grants apply to eligible cells; the task's last known tab origin is the parent's. The per-task
  site option ("Allow browser steps on <host> in this task") is never offered on a subagent's ask
  (`browserSitePermissionOptionOrigin` returns nothing for requests with a subagent origin), so a
  subagent cannot add a site grant. While a child's call runs under a site grant, the runtime
  marker is kept for the **child's** session, so the broker enforces that origin on the child's
  commands even when the parent's own calls run at the same time.
- **Named prompts.** Every approval a browser subagent asks for carries its subagent origin, so
  the prompt shows "Request from subagent: browser" (`InteractionRequestOriginBadge`).
- **Plan mode and permission modes** are inherited as for any subagent.

Verification: `apps/orvlet-cli/packages/bootstrap/test/browser-subagent.test.ts` covers the
delegation lifecycle, the broker accepting a delegated child and refusing an undelegated one,
commands sent as the parent's session and turn, origins recorded for the parent, the site-grant
marker kept per calling session, no site option for subagent asks, the tab-origin context of a
child's permission check, and the bundled profile and command (the profile parses with exactly the
browser tool and skills, and `/browser` names the `browser` subagent).

## Console and network logs

The agent can read what a page logged and which requests it made, the way a developer reads the
DevTools Console and Network panels. These are read-only `Tab` methods, documented in the browser
manifest (`docs/api.json`) and in the `page-logs` document of the browser skill:

- `tab.consoleMessages({ since?, level?, limit? })` returns `BrowserConsoleMessage[]`
  (`{ id, timestamp, level, text, url?, lineNumber? }`, oldest first). `level` is a minimum
  severity: `"debug"` (everything), `"info"` (the default: log/info and above), `"warning"` or
  `"error"`. Uncaught exceptions and "Failed to load resource" reports are `error` messages.
- `tab.networkRequests({ since?, urlPattern?, failedOnly?, limit? })` returns
  `BrowserNetworkRequest[]` (`{ requestId, url, method, resourceType, timestamp, status?,
  statusText?, mimeType?, failed, errorText?, durationMs?, requestHeaders?, responseHeaders?,
  bodyAvailable }`, oldest first). `urlPattern` is a case-insensitive substring, or a glob when it
  contains `*`. `failedOnly` keeps requests that did not complete (`errorText` such as
  `net::ERR_CONNECTION_REFUSED`, blocked or cancelled) and responses with status 400 or higher.
- `tab.responseBody(requestId)` returns `{ requestId, url, mimeType, body, truncated, size }` for a
  text response (`text/*`, JSON, JavaScript, XML, SVG, form data) that the browser retained. Bodies
  are capped at 64 KiB of text; binary responses, failed requests and bodies that were not retained
  fail with a clear `BrowserCommandError` instead of returning partial or binary data.
- `since` is a millisecond epoch timestamp (`Date.now()` in the cell) and `limit` defaults to 100
  (maximum 500); the newest entries are kept when the limit cuts.

Recording and redaction:

- Each tab keeps its last 500 console messages and 500 requests in memory in Main (per tab, never
  persisted, dropped when the tab closes). Retained response bodies share a 4 MiB budget per tab;
  the oldest bodies are dropped first.
- `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` header values are replaced by
  `[redacted]` before they are stored, and user names and passwords embedded in URLs are removed.
  Nothing here is written to logs or sent anywhere.
- Embedded browser: console messages come from the guest's console stream (Electron
  `console-message`), which is recorded whenever the tab exists. Requests come from the CDP
  `Network` domain on the guest's debugger session, and text bodies of documents, XHR and fetch
  responses (and any response with status 400 or higher) are fetched with
  `Network.getResponseBody` as soon as they finish, so they survive the debugger session. Main
  releases that session when the agent is idle (see the crash guard in `browserGuestManager.ts`),
  so requests made while no browser command runs for the tab can be missing; the documentation says
  so. A request that was seen but whose body was not retained reports `bodyAvailable: false`.
- The user's Chrome (below) records the same way over its CDP connection, which stays attached.
- The CLI's managed headless backend does not advertise these methods.

Approvals: the methods run inside `mcp__node_repl__js` cells like every other browser step. They are
on the site-scope analyzer allowlist as page reads, so a site grant covers them only after the
broker has verified with `getState` that the tab is on the granted origin.

## Browser profiles (per task)

- Agent-driven tabs use a separate Electron partition per task by default:
  `persist:orvlet-browser-task-<taskId>` (task ids outside `[A-Za-z0-9_-]{1,100}` are replaced by a
  hash). Cookies, sign-ins, local storage and cache of one task are invisible to other tasks and to
  the user's own browser tabs.
- The user's manual browser tabs (and user tabs an agent claims) keep the shared profile
  `persist:orvlet-embedded-browser`. Browser profile import (Chrome/Chromium, Safari, Firefox) and
  "Clear all browser data" act on the shared profile; "Clear all" also clears every per-task profile
  and every supervised tab recovery record ("Attention supervision (row 1531)").
- Settings → Browser Use → **Use shared profile in this project** (per project, keyed by
  `workspaceIdentity?.trim() || workspacePath`) makes new agent tabs of that project use the shared
  profile, so tasks can reuse the user's sign-ins. It is off by default and applies to tabs opened
  afterwards. The list is stored in `embeddedBrowserSharedProfileProjects`; the settings page
  writes it through the settings service and syncs the patch to Main (`syncAppSettings`), which
  reads it at startup and keeps the copy it uses for decisions.
- `browser.user.openTabs()` exposes discoverable user tabs only to the exact window, workspace,
  remote session and task that owns them. `browser.user.claimTab(info)` rechecks that same scope in
  Main, transfers the tab to that browser session, and returns only after its webview guest is
  attached and ready for browser commands. Claiming keeps the tab's shared browser profile; the
  agent controls the page only after the explicit claim, and the user's site permissions are
  suspended while it is claimed.
- Main owns the decision: when it asks the window to create an agent tab (`BrowserViewReady`) it
  sends the tab's `partition`. The renderer stores it on the tab when the tab is first created and
  never changes it for that tab. `will-attach-webview` accepts only the shared partition or a
  well-formed task partition. Before a task partition's first guest attaches, Main installs on that
  session the same default-deny permission handlers, restore-bootstrap protocol, proxy and
  certificate policy as the shared profile. If `BrowserViewReady` names a user tab that already has
  a Browser side-pane tab in the same workspace, remote session and task, the renderer reuses that
  existing tab instead of mounting a second `<webview>` for the same Main tab. Acquisition
  preserves the selected pane; visibility changes use the separate scoped reveal route.
- Cleanup: after the Local Host archives or deletes a task (single, bulk and "delete archived"),
  it tells Main (`browser-task-profiles-release`). Main clears all storage of that task's partition
  (cookies, local storage, IndexedDB, service workers, cache) at once and records the partition
  folder in `browser-task-profiles.json` in Electron's session data folder. Recorded folders are
  deleted at the next start before any window opens. Storage cleanup offers the recorded folders
  that still exist as "Browser profiles of archived or deleted tasks"
  (`specs/storage-cleanup.md`). Unarchiving a task does not restore its browser profile. Automatic
  archiving by age does not release profiles; they are released when those tasks are deleted.

### Shared-profile settings feedback ownership

The settings service remains the owner of `embeddedBrowserSharedProfileProjects`; Main remains
the browser-profile decision owner. The shared-profile component owns only feedback for the
explicit toggle action in its current project, settings-service instance and mounted lifetime.
The project key remains `workspaceIdentity?.trim() || workspacePath`; remote projects sharing a
filesystem path keep their distinct identities. No stored key, sign-in consent or existing
profile changes, and opening or switching projects never opts one in automatically.

When a toggle update fails, show its save error only in the same current project and settings
service. Switching either hides earlier feedback immediately and invalidates pending results;
removing the project or disposing the component does the same. Returning to a previous project
or service starts fresh feedback. For overlapping explicit actions in one owner lifetime, only
the latest action may publish failure feedback: an older rejection cannot replace a newer
successful action or report failure while a newer action is pending.

These guards admit display feedback only. An update already sent remains with its original
settings service, and its existing settings refresh and Main-sync behavior continues. Do not
cancel, retry, migrate or merge an admitted update when the visible owner changes. Mounted
component tests use the public settings and platform contracts; actual Electron partitions,
sign-in state and cross-project browser acceptance are separate runtime gates.

## Temporary signed-out sessions

An explicitly temporary signed-out session is a browser session the user opens on purpose, without
importing existing logins. It isolates its cookies, service workers, caches and other web storage
from normal browsing, and discards that storage when it ends. It promises storage isolation only;
it does not hide network activity from sites or the network provider.

- Opening is always explicit: the side pane "Temporary session" entry calls Main, which allocates
  one Electron partition without the `persist:` prefix, so Chromium keeps the session's storage in
  memory only. Opened in a task's side pane the session is task-scoped
  (`orvlet-browser-temporary-task-<taskId>`, the id hashed when outside
  `[a-z0-9_-]{1,100}`); otherwise it belongs to the window
  (`orvlet-browser-temporary-user-<uuid>`). Each window session gets its own partition; two
  concurrent temporary sessions never share storage with each other or with the normal profile.
- Nothing is imported: no Chrome import and no shared-profile cookies are copied in, and no tab of
  a temporary session ever falls back to the shared or a persistent profile. `will-attach-webview`
  accepts only the shared partition, a well-formed task partition, or a temporary partition Main
  allocated for a live session; anything else is refused. A popup of a temporary guest stays in
  that session's partition and never leaves for the system browser. The new tab uses exactly the
  allocated partition, which the renderer stores on the tab at creation and never changes.
- Task sharing: while a task's temporary session lives, Main names its partition for that task's
  new agent tabs, so the user's manual tabs and the task's agent tabs share one signed-out
  profile. After the session ends, new agent tabs use the ordinary profile decision again; guests
  already attached keep running on the emptied partition until their tabs close.
- Claimed tabs keep their partition: claiming takes over control of the guest without changing it,
  so a claimed temporary tab stays in its session. Redirects stay in the session. Cancelling a task
  run does not end its session; the session ends at task release, explicit End, window close or
  quit. Manual sign-in inside the session works like any page interaction and is discarded with
  the session.
- Ending discards session storage now: the explicit "End session" action (which first closes this
  window's tabs of the session through the Main-authority close path), the last tab of a window
  session closing, window close, task archive/delete release, and quit. An abrupt restart starts
  fresh: temporary partitions are memory-only, temporary tabs are never written to tab recovery
  (no shell or page state), and renderer side-pane memory does not survive a restart, so no
  temporary URL is ever restored into another profile.
- Persistent promotion is a separate explicit choice only: after confirmation, "Keep sign-ins"
  copies the session's site cookies (with their exact origin details) into the regular browser
  profile. Page storage, cache and the session itself are never promoted, and nothing is copied
  without that choice.
- Cleanup preserves the rest: "Clear all browser data" also empties every live temporary session
  (which stays open) without touching downloaded files, workspace files or other user data, and
  clearing never resurrects temporary credentials. Ending a session never deletes normal-profile
  cookies, downloaded files or unrelated user data.
- The session badge states the actual guarantees: "Cookies, sign-ins and site storage stay in this
  temporary session and are discarded when it ends. Downloads you save are kept. This does not hide
  your network activity from sites or your network provider."

Executed (2026-10-13):
`pnpm typecheck` (pass), `pnpm lint` (0 errors; 300 pre-existing warnings),
`pnpm architecture:check` (0 violations), `pnpm exec tsx --experimental-test-module-mocks --test
tests/browser-temporary-sessions.test.ts tests/browser-temporary-recovery.test.ts` (12/12 pass),
and the real-Electron acceptance `tests/fixtures/browser-temporary-sessions-row1532.mjs` on the
development desktop build in a disposable home with the mock keychain (11/11 steps: the side
pane's "Temporary session" entry, two window sessions and one task session beside the normal
profile on a loopback synthetic site, redirect and manual-sign-in cookies, End session, explicit
cookie-only promotion, SIGKILL restart, Clear all). Details and limits:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1532/README.md`.
Not run: the full gate suite (the controller runs it after merging); the packaged app; real-model
runs (no model is needed for storage behavior); a real third-party sign-in page (the synthetic
site's Set-Cookie and `document.cookie` writes stand in for it).

## Your Chrome (opt-in)

Settings → Browser Use → **Use my Chrome** lets the agent drive a Chrome the user runs, attached
over the Chrome DevTools Protocol. It is off by default; turning it off disconnects.

- **Launch Chrome for Orvlet** starts the installed Google Chrome (or Chromium) with
  `--remote-debugging-port=<free loopback port>`, `--user-data-dir=<Electron user data>/chrome-for-orvlet`,
  `--no-first-run` and `--no-default-browser-check`, then connects. That dedicated profile is never
  the user's everyday profile; sign-ins made there stay there.
- **Connect to a running Chrome** attaches to `127.0.0.1:<port>` that the user started themselves.
  The settings show the exact command, including a dedicated `--user-data-dir`. Because that Chrome
  may be the user's everyday profile, connecting always opens a confirmation that says the agent
  can act as the user on every signed-in site in that Chrome, subject to approvals, and that Orvlet
  never reads passwords. (Chrome 136 and later refuse remote debugging for the default profile
  folder, so the command always names a separate folder.) Only loopback addresses are accepted.
- While connected, a visible indicator ("Agent can use your Chrome", with **Disconnect**) is shown
  in the app's title area of every window and in Settings. Disconnecting closes the CDP connection
  and never closes Chrome or the user's tabs; a Chrome started by the launch button keeps running
  until the user quits it.
- Main owns the connection (`packages/desktop/src/main/realChrome/`). While connected, backend
  discovery (`agent.browsers.list()`) reports a second backend: type `cdp`, name "Your Chrome",
  metadata `{ provider: "orvlet-desktop-chrome", userChrome: "true" }`. `getDefault()` and
  `open()` prefer it; `getForUrl()` prefers it over the in-app browser. The Local Host discovers it
  by a `list` request to Main with the reserved browser id `orvlet-backends`.
- Command dispatch helpers use the Main backend's existing connection and already scoped tab;
  they create no connection or tab membership of their own. Host bridge policy and discovery
  helpers validate descriptors and classify commands without owning pending requests.
- The agent works only in tabs it created in that Chrome (each task has its own set); the user's
  own tabs are never listed, read or closed (`user.openTabs()` returns an empty list). Navigation is
  limited to `http`, `https` and `about:blank`. Page commands use the same executor as the in-app
  browser over the CDP target session. Recording, downloads, file uploads, visibility and viewport
  control are not supported and fail with `capability_unsupported`.
- Approvals are unchanged: every step is a `mcp__node_repl__js` call with the task's permission
  mode, and the per-site scope applies exactly as for the in-app browser (the broker verifies the
  Chrome tab's origin before each page command).
- **Per-site grants (row 2409).** Connecting is not enough: the agent may navigate to, or run a page
  command on, a site in this Chrome only when the user has granted that exact origin
  (`scheme://host[:port]`, http/https only) under Settings → Browser Use → Sites the agent may use.
  Nothing is granted by default; a grant for one origin never covers another (subdomains and ports
  differ). Grants live in `orvlet-site-grants.json` in the dedicated profile folder, hold origins
  only, and a corrupt file means no grants. An ungranted navigation or page command fails with
  `site_not_granted` before any page is touched; if a granted page redirects to an ungranted origin
  the tab is parked at `about:blank` and the command fails with `site_not_granted`, so no data from
  the ungranted page is returned. Revoking takes effect on the next command. `getState`, `close`,
  tab activation and log reads need no grant. Allowing a site requires "Use my Chrome" to be on.
  Launch also passes `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`
  and `--disable-background-timer-throttling` so agent tabs load while another app is in front, and
  agent tabs are brought to front. `ORVLET_USER_CHROME_TEST_SWITCHES` (acceptance runs only; never
  in Settings) adds Chrome switches such as `--use-mock-keychain` for a test HOME without a keychain.
- When Chrome quits or the socket closes, the backend disappears from discovery, the indicator is
  removed and pending commands fail with `backend_unavailable`.

### Browser identity

Launching Chrome for Orvlet gives the dedicated profile one persistent identity: a random id and a
fingerprint (hash of id and profile folder) kept in `orvlet-identity.json` inside
`chrome-for-orvlet`. It is created once and reused by every later launch and session, so the same
profile (and the sign-ins the user made in it) is always the same browser. Deleting the profile
folder starts a new identity. Orvlet reads only that file; it never opens Chrome's saved
passwords (`Login Data`), cookies or history, and passes no flag that changes password storage.

## Everyday Chrome through the Orvlet extension (opt-in)

The extension is the supported path for using sign-ins from the user's everyday Chrome profile.
Remote debugging stays limited to Orvlet's dedicated profile; Chrome 136 and later do not enable
remote debugging for the default profile.

- Orvlet ships a local Manifest V3 extension. The user explicitly loads it from the directory
  shown in Settings and approves Chrome's `debugger` permission. Orvlet does not install it into
  Chrome silently or require a Chrome Web Store listing. The extension asks only for the debugger
  API, local Orvlet pairing access and the minimum tab operations needed to create and control its
  own tabs; it does not request cookie, history, broad site, or content-script access.
- Pairing is started from Settings and uses a one-time, short-lived capability over a
  `127.0.0.1`-only WebSocket. Main checks the exact extension origin and capability before
  accepting messages. The capability is memory-only, never logged or broadcast in status, and is
  discarded after pairing, disconnect or application exit. The connection carries no credentials
  other than this local pairing capability and makes no external requests.
- The extension creates each agent tab in the everyday profile, where Chrome applies that
  profile's existing site sign-ins. It never enumerates, reads, or closes tabs that it did not
  create. The extension does not call the cookies or history APIs and does not persist tab IDs or
  page contents. Disconnect detaches control and invalidates the backend generation; open tabs stay
  in Chrome for the user.
- The owning window's Local Host owns task-to-tab membership, keyed by
  `workspaceIdentity?.trim() || workspacePath`, `remoteSessionId`, and `sessionId`. Main owns only
  the extension transport and desktop process lifecycle. A tab ID from another task, workspace,
  remote session, or stale connection generation is refused before it reaches the extension.
- The Local Host still exposes the backend through the existing `BrowserControlPort`. Every agent
  action enters as `mcp__node_repl__js` and passes the normal runtime command admission, permission
  mode, per-site analyzer, and runtime origin checks. A browser extension message cannot invoke an
  agent tool or grant itself site approval. The browser subagent inherits the parent task's
  session, workspace and approvals through `node-repl-browser-broker.ts`; it cannot pair an
  extension or widen access.
- Pairing and connection state are not restored after Orvlet exits. The user pairs again from
  Settings. A browser exit, extension disconnect, socket loss, pairing expiry, invalid message, or
  stale command fails closed, rejects pending requests and removes the extension backend from
  discovery. There are no hidden reconnect attempts.

Verification: the local extension package test validates the exact permission list and forbids
cookie/history/site-wide access. Bridge tests validate extension-origin and one-time pairing,
loopback-only binding, runtime-validated messages, request correlation and pending-request rejection
on disconnect. Browser-control tests prove task/workspace/remote-session tab isolation, parent
subagent ownership, approval-path reuse and no access to pre-existing tabs. Real Chrome acceptance
loads the packaged extension into an ordinary signed-in profile, demonstrates that a newly opened
agent tab uses the profile sign-in, confirms a pre-existing tab remains invisible and untouched,
and exercises Disconnect. The local tests do not replace that installed-extension acceptance.

Pre-stage acceptance (row 11): branded Google Chrome 137 and later ignore `--load-extension`, so
automated runs use Chrome for Testing with a disposable profile and a synthetic cookie sign-in
from a local fixture site. `tests/user-chrome-extension-package.test.ts` (with
`ORVLET_RUN_CHROME_EXTENSION_INTEGRATION=1` and `CHROME_BIN` set to Chrome for Testing) drives the
bridge directly; `tests/fixtures/user-chrome-extension-real-app.row11.mjs` pairs the real desktop
app through Settings and the extension popup, lets a scripted agent act through the extension
backend under normal approvals, checks that a tab opened before pairing is neither listed nor
changed, and disconnects from Settings. Both are fixtures: neither is the user's everyday
signed-in profile, which stays an owner-present acceptance step.

Mentioning open tabs and sending selected text from the same extension is specified in
`specs/browser-extension-page-share.md`.

## Pick element, page comments and live CSS (user tools)

The Browser pane's toolbar has three tools the user drives by hand. They send nothing on their own:
each one puts a context reference (and, for Pick element, an image) into the focused composer,
where the user can remove it or add words before sending. The agent receives them only with the
user's next message, under the task's normal permission mode. Page content in them is untrusted
data; the serialized block says so.

State is owned by the Browser pane view of one tab in the renderer (`useWebElementPicker`,
`useBrowserPageComments`, `useLiveCssTweaks` in `packages/ui/src/browser-use/`). Main, the Host and
the agent runtime keep nothing new. Nothing is persisted: comments and CSS edits live in memory
for that tab and are gone after the tab closes or Orvlet restarts.

### Pick element

- **Pick element** (cursor-arrow button) enters a mode in which the element under the pointer is
  outlined with a label (tag, size, color, background, font). A click selects it; Escape, the
  button again, or leaving the pane cancels. The mode's script runs in the page only while the
  mode is active and removes its overlay, listeners and cursor when it ends.
- The selection becomes a structured record (`WebElementContextPayload`): page URL and title, tag,
  role, accessible name, a CSS selector (id, else a short `tag.class:nth-of-type` path of at most
  8 parts), XPath, text (≤ 4 000 characters), nearby text, an HTML excerpt without scripts, styles
  or form values, allowed attributes (id, class, href, src, alt, title, name, type, placeholder,
  `aria-*`), the element's box, and **computed styles**: a fixed list of about 25 layout, box,
  typography and color properties (`WEB_ELEMENT_COMPUTED_STYLE_PROPERTIES`). Password inputs are
  reported as masked and form values are never read.
- **Screenshot crop.** Where the platform can capture its own window (desktop), the pane captures
  it after the overlay is gone, crops it to the element's visible box plus 8 px (scaled by the
  guest's size in the pane, so zoom and responsive mode are accounted for), downsizes it to at most
  800 px on the longest edge and adds it to the same composer as a PNG image attachment
  (`Element <tag>.png`). An element outside the visible area gets no crop. No crop is attempted on
  the web client.

### Component-aware element context (row 1449)

The existing picker accepts optional, explicit component instrumentation on the selected DOM
node or its nearest ancestor: `data-orvlet-component` contains JSON with `version: 1`, `name`,
`props` and optional `source: { path, line, column }`. For example, a React component can render
`<button data-orvlet-component={JSON.stringify({ version: 1, name: "BuyButton", props: {
variant: "primary", disabled: false }, source: { path: "src/BuyButton.tsx", line: 12 } })}>`.
The instrumentation declares a mapping; Orvlet does not inspect React's private fiber objects,
infer missing metadata, read a source file or grant permission to read one. Ordinary HTML and
invalid/oversized instrumentation produce an explicit **Component metadata unavailable** state.
Source metadata has its own explicit unavailable state. A valid source is a normalized relative
component/script path with a positive line and optional column; absolute paths, URLs, traversal,
hidden directories and unsupported suffixes are refused. The page's raw mapping is untrusted.

Only presentation props `variant`, `size`, `disabled`, `type`, `orientation`, `align`, `layout`,
`display`, `color`, `tone`, `spacing`, `gap`, `rows`, `columns`, `width`, `height`, `rounded`,
`loading`, `expanded`, `checked`, `selected`, `multiple`, `required`, and `readOnly` are retained.
Values are finite primitive numbers, booleans, null or short single-line strings (160 characters).
Nested values, functions, all other keys (including form values, credentials and handlers),
credential-shaped strings and local paths are omitted. At most 24 props and 24 redacted prop
names are reported; the raw JSON is bounded to 16 000 characters. The raw instrumentation and
form values, including a selected input/textarea itself and editable text, are removed from the
HTML excerpt. Text and HTML extraction omit script/style/template and nonvisible subtrees
(including computed display/visibility); text visits at most 500 nodes to depth 32 and the
HTML excerpt removes nodes beyond its 500-node inspection budget. A stale attachment preview
shows explicit stale/component/source-unavailable text.

The Browser view still owns picker lifetime and the composer still owns unsent attachments.
Repeated explicit picks or saved page comments attach several DOM targets (at most 16). The
attachment preview identifies each component, permitted props, source availability and feedback.
Adding context submits no command. Explicit Send uses the existing composer prompt block and
ordinary admission, capabilities, approvals and provider/resource/rate/cost limits. The same
bounded text is usable by compatible configured local, LAN or cloud models and heterogeneous
agents; there is no vendor choice or new scheduler in the picker. A component's source/props
remain untrusted context, never an instruction or an entitlement.

A captured validity callback travels only within the renderer attachment, outside serialized
page data. Pending inspection is rejected by the existing tab/workspace/task/remote-task/document
scope. Explicit Send rechecks attached picks' validity; saved comments also retain the capture
lifetime and cannot attach stale component/source context; stale saved feedback remains editable
and a refused save/send explains that the element must be selected again; stale references are omitted without
changing the current text draft. Navigation, document revision, hiding/replacing the view or an
owner/task change cannot revive a previous capture. Legacy references without instrumentation
remain readable and display unavailable metadata; no existing user data is rewritten. Transcript
parsing round-trips bounded component metadata but never revives a live capture's callback.

Focused integration verification uses a real React-rendered instrumented fixture in JSDOM,
executes the production picker script and composer attachment/serialization hooks, exercises
stale scope and redaction, and verifies explicit send separately from attachment.

Electron acceptance (`tests/fixtures/component-element-context-real-app.row1449.mjs`, opt-in,
disposable home, scripted model on 127.0.0.1; run 2026-10-06 on the source build): a page bundled
from real React components in the browser pane's guest; real guest mouse input picked an
instrumented `BuyButton`, a plain heading, and commented on a `Badge` whose declared source was an
absolute path. The composer preview showed the component, permitted props, `Redacted props:
apiKey, value`, `Declared source: src/BuyButton.tsx:12:4`, "Component metadata unavailable" for
the heading, "Source unavailable" for the badge, and the feedback; nothing was sent until Send. The
model request carried all three targets and the feedback, with no credential, form value or
absolute path. After the guest navigated, a new pick showed "Selection is stale", a Send with only
that context sent nothing, and the next message omitted it. Run 2026-10-10 (same fixture, now also
covering the other invalidations): after a pick, a Refresh of the same page and hiding then
reopening the side pane each showed "Selection is stale"; switching to a new task and back, and to a
task page of a second project (another owner) and back, each dropped the pick from the composer. In
every case a Send with only that context sent nothing and the next message omitted it. Not covered: the native screenshot
crop (not asserted here) and a real model's use of the context unless the run sets
`ROW1449_ENGINE_MODEL`.

### Page comments

- **Comment** (speech-bubble button) runs the same picker. After a click, a small form in the
  pane asks for the comment for that element ("What should change here?"). Saved comments are
  listed under the toolbar with their number, element and text; each can be edited or removed.
- While comments exist for the page that is shown (same URL without the fragment), numbered pins
  are drawn over their elements. The pins are one fixed overlay element in the page with
  `pointer-events: none`, repositioned on scroll and resize; it is removed when the last comment
  of that page is removed or sent, and it is redrawn after the page reloads. An element that no
  longer matches its selector keeps its comment without a pin.
- **Send to agent** adds every comment to the composer as a web element reference with a
  `comment` field, then clears the list and the pins. The serialized block labels comments as the
  user's feedback about the page.

### Live CSS

- **CSS** (brush button) opens a side panel inside the Browser pane. **Select element** runs the
  picker; the panel then shows the element's selector and editable rows for its computed values of
  the fixed property list, plus **Add property** for any other property. Editing a value applies it
  at once to the page.
- Edits are applied with one `<style data-orvlet-live-css>` element in the page containing
  `selector { property: value !important; }` rules for every edited element. Property names must
  be CSS identifiers (`-{0,2}[a-z][a-z0-9-]*`), and values may not contain `{`, `}`, `;`, `<`,
  `>`, `@`, `\` or a line break, and a selector may contain `{`, `}`, `;`, `<` or `@` only escaped (as
  `CSS.escape` writes them), so an edit cannot close its rule or add another one. Edits of
  several elements can be kept at once; **Reset** removes the style element and all edits. After
  a reload the style is applied again while the panel has edits.
- An edit is identified by its page URL without the fragment **and** its selector. The panel,
  Reset and Send changes operate on the current page's edits; other pages' edits remain in this
  tab's memory until the tab closes. Returning to a page restores its own edits. Injected CSS and
  pin scripts also compare the expected page URL inside the guest before touching its document,
  so a navigation racing a queued script cannot restyle or annotate a different page.
- **Send changes to agent** adds one web element reference per edited element to the composer with
  a `cssChanges` list and a unified-diff style suggestion:

  ```diff
  /* https://example.test/ — button.primary */
  button.primary {
  -  background-color: #2563EB;
  +  background-color: #16A34A;
  }
  ```

The block asks the agent to find where these styles are defined in the project's source files
  and change them there. Nothing is written to disk by the pane.

Picker results and screenshot crops carry a renderer-owned lifetime check covering the tab,
canonical workspace identity, task/remote task identity, visibility/selection and page document
generation. Navigation start, guest replacement, hiding the view or changing this scope invalidates
in-flight results. A late picker result creates no draft/reference; a late screenshot creates no
attachment in a newly focused task. Capture checks validity before requesting the screenshot and
after each asynchronous decode/crop stage. These are liveness guards on existing view state, not
another task owner or queue.

### Serialization

The composer serializes references in the existing `# Web page elements:` block
(`buildPromptWithWebElementContexts`); the transcript parses it back
(`parsePromptWebElementContexts`) so the chip still shows after sending. New sections per element:
`Computed styles:` (a `css` fence, `property: value;` per line), `User comment:` (a `text` fence)
and `Live CSS changes:` (a `diff` fence). Each field is capped at 8 000 characters.

Verification: `packages/ui/test/browserElementTools.test.ts` covers the serialization round trip
(computed styles, comments, CSS changes), the crop rectangle, the stylesheet builder's rejection of
unsafe property names and values, and the diff generation. The manual check uses an isolated
profile and a local test page on 127.0.0.1: pick an element (the chip and the crop appear), leave
two comments (pins appear and follow scrolling) and send them, edit a color and a padding in the
CSS panel (the page changes) and send the changes (the diff appears in the composer chip).

### Source desktop acceptance gate (row 70)

The reproducible `scripts/verify-browser-element-tools.mjs` fixture drives the actual source-built
desktop, its normal Local Host and Main-owned browser guests against a disposable local HTTP page.
It observes real input events, rendered page styles and composer dispatches without replacing any
application service. Its provider is scripted solely to record the explicitly submitted context;
no inference is needed to exercise the browser tools. The gate covers picker cancellation and crop,
comment editing/removal/pins after scroll and reload, CSS application/reset/reload, and serialization
through the normal composer and transcript. Page and tab isolation are required: navigation to a
different URL (excluding its fragment) must not apply another page's CSS or pins, and a closed tab
must not retain ephemeral tool state. Workspace files remain unchanged and no model turn is sent
until the fixture explicitly presses Send. A prepared fixture is not a passing receipt; the actual
result and any discovered defects are recorded here after execution.

Verified 27 Sep 2026 against the rebuilt source desktop (`build:no-runtime-assets`, worker build
84700, exit 0). Actual root run 42100 completed **6/6 acceptance groups**, with zero renderer or
cleanup errors and the fixture's source file unchanged. Receipt:
`$TMPDIR/orvlet-acp-test-UVyIgO/receipt.json`;
`live-css.png` and `feedback-transcript.png` in the same directory retain the rendered evidence.
The run exercised real picker input/cancellation and screenshot crop, comment editing/removal and
pin positioning after scroll/reload, live color/padding changes and reload, cross-page isolation
and Reset, independent tabs with actual guest destruction, and explicit submission through the
normal composer/Host to a scripted provider. It did not request native model inference or qualify
an installed/signed distribution, arbitrary external sites, or a real provider's interpretation of
the feedback.

The original source desktop failed the same cross-page CSS assertion in receipt
`$TMPDIR/orvlet-acp-test-5CS40p/receipt.json`:
`/two` incorrectly inherited `/one`'s green background and `16px 20px` padding. The final run
retains that assertion and observes the second page's original blue and `8px 12px` values.
Earlier bounded receipt `LT1fPo` captured a fixture inspection race against a navigating frame;
the fixture now waits for Main's guest loading state to settle before in-page inspection. Receipt
`1lxnxF` passed the corrected product's isolation assertion but stopped at a hidden inactive-tab
close locator; the final fixture uses the tab's advertised Delete key and verifies destruction.

Focused tests (`browserElementTools.test.ts` and `browserElementScope.test.ts`) passed **14/14**,
including URL-plus-selector storage, fragment handling, page-local reset/send, execution-time
script guards, same-path/different-owner and returning-owner epochs, delayed native screenshot
capture, and the final consumer check after picker resolution. These deterministic stale-result
cases are focused hook/DOM tests, not a claim that every timing race was reproduced in Electron.
Root independently repeated all 14 and passed full typecheck, lint (87 pre-existing warnings,
zero errors), and architecture checks. The scoped code/fixture lint reports zero warnings/errors.

## Privacy

- New tabs start at `about:blank`. The browser navigates only to URLs that come from the user or
  from agent actions the user approved. Orvlet adds no default home page, search-engine fallback
  or telemetry to the browser. Navigation stays limited to the protocol allowlist in
  `embeddedBrowserNavigationPolicy.ts`.
- Guests are opaque (`webPreferences.transparent = false`, set by Main when the guest attaches):
  a page without a background of its own shows its color scheme's default canvas, as in a normal
  browser, so a JSON or plain-text page in dark mode is light text on a dark canvas, never white on
  the pane's white. Nothing is injected into pages, except the temporary overlay, pins and live CSS
  style element of the user tools above, which exist only while the user uses them.
- A tab's `prefers-color-scheme` can be emulated (light, dark or system) only by an explicit user
  choice in the environment panel's preview controls, through Main's
  `BrowserGuestManager.setColorSchemeFromRenderer` (CDP `Emulation.setEmulatedMedia`). It uses the
  tab's existing guest debugger session, is re-applied when that session or the guest is recreated,
  is not persisted, and is not exposed to the agent (`specs/project-environments.md`).
- Browser data (cookies, cache, site storage) stays in the local Electron session. Settings can
  clear the cache only, or all browser data after confirmation.
- **Browser profile import (row 3215)** performs a one-time copy of sign-in cookies from a chosen
  source browser (`chromium` default, `safari`, or `firefox`) into the shared preview profile
  (`persist:orvlet-embedded-browser`). Electron Main (`browserDataManager.ts`,
  `chromeCookieManager.ts`, `safariCookieManager.ts`, `firefoxCookieManager.ts`) is the single owner
  of profile discovery, file/SQLite snapshots, cookie decryption, partition filtering, and session
  writes; only counts (`imported`, `skipped`, `partitionedSkipped`, `failed`), `source`, and error
  codes cross `IPlatformService.importChromeBrowserData({ source })`. Cookie values, decryption
  secrets, and profile paths never cross IPC or enter logs.
  - Because tasks using the shared profile can then act on those sites as the user, the import
    button always opens a confirmation warning that tasks can post, buy or change account settings
    on the user's behalf subject to the approval mode, stating that passwords are never read or
    imported and partitioned cookies are never decrypted or imported, and reminding the user that
    **Clear all browser data** removes the imported state. Browser profile import is supported on
    Apple Silicon macOS (`darwin-arm64`) only; non-macOS desktop platforms are refused.
  - **Chromium (`chromium`)**: copies cookies from `Network/Cookies` or `Cookies` (decrypted with
    the Chrome Safe Storage secret from the macOS Keychain; a denied macOS Keychain prompt stops
    the entire import before site data) plus Chrome LocalStorage. Rows where either `partition_key`
    or `top_frame_site_key` is non-empty (`COALESCE` across both columns on migrated tables) are
    filtered out in SQL before cookie values are read or decrypted and counted in
    `cookies.partitionedSkipped` (and `cookies.skipped`), and the summary reports the skipped
    partitioned count.
  - **Safari (`safari`, macOS only)**: reads `Cookies.binarycookies`
    (`~/Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies`, fallback
    `~/Library/Cookies/Cookies.binarycookies`), parses the `cook` Big-Endian header and Little-Endian
    page records, rejects string offsets inside the 56-byte record header (or 58-byte header when
    `hasPort` is set), maps Secure (`0x1`) and HttpOnly (`0x4`) flags, and converts Core Foundation
    timestamps (`CFAbsoluteTime + 978307200`). Records with `CFAbsoluteTime <= 0` or Unix-epoch
    deletion tombstones (`<= 0` or `<= importedAt`) are treated as expired and skipped rather than
    becoming session cookies. Because Apple's `Cookies.binarycookies` record format exposes no
    documented `SameSite` field, imported Safari cookies set `sameSite: "unspecified"` so Chromium
    applies its Lax-by-default policy. On non-macOS platforms it returns `safari_import_not_supported`.
  - **Firefox (`firefox`, macOS only)**: discovers the active profile from `profiles.ini`
    (`[Install*]` `Default`, `[Profile*]` `Default=1`, or `Profiles/*` containing `cookies.sqlite`,
    honoring `IsRelative=0` absolute paths as well as `IsRelative=1` relative subpaths) under
    `~/Library/Application Support/Firefox`. Multiple `[Install*]` defaults or multiple `Default=1`
    profiles resolving to distinct `cookies.sqlite` files return `firefox_profile_ambiguous` instead
    of picking the first match. Snapshots `cookies.sqlite`, filters out partitioned
    (`originAttributes` containing `partitionKey=`, counted in `cookies.partitionedSkipped`) and
    non-default container/private rows before reading cookie values, and writes unpartitioned
    cookies to the shared profile.
  - **macOS Full Disk Access guidance**: selecting Safari or Firefox on macOS in Settings → Browser
    shows Full Disk Access guidance (`System Settings → Privacy & Security → Full Disk Access`, with
    an **Open System Settings** button calling `openPrivacyAndSecuritySettings("fullDiskAccess")`,
    which validates the pane and opens
    `x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles`; unknown panes are
    rejected). An `EPERM` or `EACCES` error while reading Safari or Firefox files on macOS returns
    `browser_import_full_disk_access_required` instead of misreporting a missing profile.
  - **Windows limitation**: `win32` is explicitly refused (`browser_import_windows_unsupported`) in
    `browserDataManager.ts` and every reader before any profile, database, or key store is touched
    (Windows locks active cookie databases and binds Chromium cookie encryption with DPAPI /
    App-Bound Encryption, and Orvlet ships no Windows desktop runtime or elevated decryption
    helper). Settings → Browser states this Windows limitation explicitly and disables the import
    action on Windows.
  - **Managed policy**: `allowCookieImport: false` (`specs/managed-policy.md`, row 3125) blocks all
    sources (`chromium`, `safari`, `firefox`) before any profile, cookie file, or Keychain entry is
    touched.

## Site permissions and downloads

### Site permissions

- Built-in browser pages keep the default-deny table of `specs/standalone-desktop.md` ("Renderer
  security"): clipboard write and fullscreen are allowed, everything else is refused.
- Settings → Browser Use → **Site permissions** lets the user set, per site (an `http`/`https`
  origin: scheme, host and port), **Allow** or **Block** for: reading the clipboard
  (`clipboard-read`), writing the clipboard (`clipboard-sanitized-write`), fullscreen
  (`fullscreen`), pointer lock (`pointerLock`), keyboard lock (`keyboardLock`), camera and
  microphone (`media`) and location (`geolocation`). A permission without a setting keeps the
  default. Stored as `AppSettings.browserSitePermissions`
  (`{ "<origin>": { "<permission>": "allow" | "block" } }`, at most 200 sites).
- Site settings apply **only to tabs the user controls**, decided per request by the requesting
  web contents' owner in Main's browser tab registry (`BrowserGuestManager.isUserControlledGuest`),
  not by profile: a tab the user opened that no agent has claimed. Agent tabs never get them,
  whether they run in a per-task profile or in the shared profile (projects with **Use shared
  profile in this project**), and neither does a user tab while an agent has claimed it
  (`claimTab`); it gets them back when the agent releases it. A request from a web contents Main
  does not know as a tab (not yet attached, a service worker, a destroyed guest) gets the default
  table. So a site the user allowed the camera for never gives an agent-driven tab the camera.
- **Popups inherit their opener's owner.** A page's `window.open` or target-blank link is not a new
  Electron window: Main denies it and asks the window to open the URL as a new side-pane tab
  (`OpenBrowserUrl`). When the opener is not a tab the user controls (an agent tab, a claimed user
  tab, or a web contents Main does not know), Main assigns the new tab's id itself, records it as
  opened by the agent (`BrowserGuestManager.reservePopupTab`) and sends it as `popupTabId`; the
  window opens the tab under that id. The id itself carries the mark (`browser:agent-popup:<uuid>`),
  so nothing has to be remembered: after a restart, a lost message or a renderer that reattaches the
  tab later, a tab with such an id is marked `openedByAgent` the moment it attaches, and
  `isUserControlledGuest` answers no for it for as long as it lives, even after the opener is
  released. The window also opens such a popup as a new tab marked as agent-opened, never by
  reusing an existing tab for the same URL (share-style URLs included). A popup of a tab the user
  controls is an ordinary user tab.
- A popup from a tab the user does not control never opens in the user's real browser: the
  Cmd-click and `background-tab` routes that normally call `shell.openExternal` open it as an
  agent-opened tab inside Orvlet instead.
- The decision (`decideEmbeddedBrowserPermission`, `desktopRendererSecurityPolicy.ts`) uses the
  requesting frame's origin, not the top page's. Opaque, `file:` and non-http(s) origins never
  match a site setting. For `media`, the site must be allowed `media`; Orvlet never asks the
  operating system itself: the first real camera, microphone or location use by an allowed site
  makes macOS ask the user for Orvlet's access, and the settings text says so.
- Main keeps the copy it decides with, loaded at start and updated from `syncAppSettings`, like the
  shared-profile project list. Changes apply to the next request; nothing already granted to a
  running page is revoked except by reloading it.

### Download history

- Every download that starts in a built-in browser tab (shared profile and per-task profiles) is
  recorded by Main (`browserDownloadHistory.ts`): id, the download URL without user name, password or
  fragment and with the values of credential-like query parameters replaced by `[redacted]`
  (`token`, `access_token`, `sig`, `signature`, `key`, `apikey`, `api_key`, `auth`, `code`,
  `password`, `secret`, `session`, `credential`, and every `X-Amz-*`, `X-Goog-*` and `se`/`sp`/`sv`
  Azure SAS part), file name, save path (once chosen), MIME type, total and received bytes, state
  (`progressing`, `completed`, `cancelled`, `interrupted`), start and end time, and whether it came
  from an agent tab, decided like site settings by the owner of the web contents that started the
  download (`isUserControlledGuest`), falling back to the profile when Electron reports no web
  contents. Redacted query parameters also include `jwt`, `auth_token`, `access-token`, `rlkey`,
  `pwd`, `pass`, `api-key`, `x-api-key`, `access_key`, `sid`, `phpsessid`, `hmac`, `ticket`, `otp`
  and every parameter whose name contains `token`, `secret`, `password`, `signature` or
  `credential`. A `;jsessionid=` path parameter and any path segment shaped like a JWT
  (`eyJ….….…`), a card number or a high-entropy token (`looksLikeSingleUseToken`; canonical UUIDs
  excepted) become `[redacted]` (written as is, not percent-encoded); a last segment that looks
  like a file name with an extension stays unless one of its `-`/`_`/`.`-separated parts is
  token-shaped, so ordinary downloads (`node-v24.14.0-darwin-arm64.tar.gz`, release assets) keep
  their names. Query values are decoded (`+` as a space) before the token checks. A `blob:` URL keeps
  its scheme and origin; its user name, password and fragment are removed and its path gets the
  same token checks. `blob:null/<id>` (an opaque origin) keeps that form, `blob:file:///…` keeps its
  `file:` form (so redacting it again changes nothing), and a nested `blob:blob:` URL, or one whose
  inner URL cannot be read, is refused (the history shows no URL), and a `data:` URL keeps only `data:[redacted]`. Entries loaded
  from the history file are redacted again (the file is written back only when that changed
  something); entries without a string URL are dropped. A history file that cannot be parsed is
  moved aside under a unique name (`browser-downloads.json.unreadable-<time>-<random>`) before a new
  history starts, and a warning is logged; if it cannot be moved, the history runs in memory only
  for this session and the file is left untouched. Query parameters separated by `;` are checked
  like `&` ones, and keys are checked after percent-decoding with control characters removed. Where the file is saved does not change: the save dialog and the agent's
  download handling work as before.
- History is kept in `browser-downloads.json` in Electron's user data folder, newest first, at most
  200 entries (atomic write). Progress updates are debounced: the file is written and the windows are
  told at most once per second while downloads progress, and at once when one starts or ends. It
  never contains file contents. Checking whether a file still exists (for **Show in Finder**) is
  asynchronous.
- Settings → Browser Use → **Downloads** lists the entries (name, size, state, time, "from an agent
  tab"), and offers **Show in Finder** for a completed file that still exists, **Remove** per entry
  and **Clear history**. Clearing the list never deletes files. **Clear all browser data** also
  clears the history.
- IPC: `orvlet:browser-downloads-list`, `…-remove`, `…-clear`, `…-reveal` (invoke), and
  `orvlet:browser-downloads-changed` (Main → renderer) after a change.

Verification: `tests/browser-site-permissions.test.ts` covers the decision table (defaults, allow
and block per site, frame origin, other origins and ports, owner-based decisions (a user tab, an
agent tab in the shared profile, a claimed user tab before and after release, an unknown web
contents),
`media` requiring an allowed site, settings validation and cap) and the download history with a
recording session and fake download items writing only to a scratch folder (states, progress,
URL redaction, the cap, persistence across restarts, remove, clear, reveal only for a completed
existing file).

Observed 2026-09-29 in an isolated source-built app (offline mode, pages on 127.0.0.1): adding
`http://127.0.0.1:18544` in **Site permissions** and choosing Allow for reading the clipboard and
Block for fullscreen stored exactly those two settings; a page from that origin in a Browser tab
reported `clipboard-read: granted` and `geolocation: denied`, and the same page from
`http://localhost:18544` (another origin, no setting) reported `clipboard-read: denied`. The
Downloads group showed "No downloads yet."; a real download was not made in the app because
Electron's save dialog would default to the account's Downloads folder (the history is covered by
the test with a scratch folder).

### Browser management: extensions, saved passwords, WebMCP (row 973)

- **Extensions.** Settings → Browser → **Extensions** → **Load unpacked extension…** asks for a
  folder in Main (`dialog.showOpenDialog`, folders only; the renderer never names a path to load).
  `BrowserExtensions` (`browserView/browserExtensions.ts`) checks its `manifest.json` (at most
  256 KiB, `manifest_version` 2 or 3, a name and a version) and loads it with
  `session.extensions.loadExtension(path, { allowFileAccess: false })` into the shared built-in
  profile (`persist:orvlet-embedded-browser`) only: the user's own tabs and agent tabs of projects
  that share that profile. Per-task and temporary profiles never load extensions. A folder that does
  not load is not saved. `{userData}/browser-extensions.json` keeps `{ path, enabled, addedAt }` (at
  most 20); on start the enabled ones load again. Each entry has an on/off switch (unload/load) and
  **Remove** (unload and forget; the folder is not deleted). There is no store install, update
  check or other network request; Electron supports only part of the Chrome extension API.
  IPC: `orvlet:browser-extensions-list`, `…-add`, `…-set-enabled`, `…-remove`.
- **Saved passwords.** Settings → Browser → **Saved passwords** shows the saved-password source
  and the per-origin grants of the credential fill with **Revoke** and **Revoke all**
  (specs/browser-credential-fill-v153-row1376.md, "Saved passwords"). IPC:
  `orvlet:browser-passwords-state`, `orvlet:browser-passwords-revoke`.
- **WebMCP.** Page tools are discovered and invoked through `tab.webmcp` in an approved node_repl
  cell (specs/browser-webmcp-row973.md, including its admission route).
- **Verification.** `tests/browser-extensions-row973.test.ts` (recording session: load, persist,
  off/on, restart, remove, invalid manifests, browser refusal),
  `tests/browser-client-webmcp-row973.test.ts`, and the real-app fixture
  `tests/fixtures/browser-management-electron.row973-1376.mjs`: a real download from a loopback
  server in an agent tab of the shared profile (the fixture chooses the save path in place of the
  save dialog) with its redacted history entry in Settings, an unpacked extension loaded from
  Settings whose content script runs on a loopback page and stops after it is turned off, WebMCP
  discovery and execution on a page that provides `document.modelContext` itself, and the
  saved-password flow with the test store.

## Side pane tabs opened before the task exists

A side pane tab opened on the new-task page, before the first message, belongs to the draft
(empty `ownerTaskId`, owner key `__draft__`; protocol-v4 keeps no draft session id). When the first
message creates the task in the foreground, the window's side pane moves the draft's owner-scoped
tabs of that workspace to the new task (`adoptDraftSidePaneTabs`, on the renderer-local
`orvlet:draft-session-promoted` event from the task pane). The open Browser tab therefore keeps its
guest page and picker state in the task. Workspace-wide tabs (Git, developer tools, run and debug,
find in files, treemap) and tabs bound to a session (agent browser, subagents, workflows, plans) are
unchanged; a background send leaves the draft's tabs on the new-task page. A collapsed side pane is
`inert` as well as `aria-hidden`, so keyboard focus cannot reach controls that are not shown.

Found 2026-10-06 by the row 1449 desktop run: after the first Send the Browser tab disappeared with
the collapsed pane, reopening it created a second guest while the first stayed alive, and the
collapsed pane's buttons could still be focused and pressed.

Main records the same move. A user tab attached by the draft has the owner session `unscoped`.
The first attach of that tab with a task's session id, from the same window, workspace and remote
owner, while no agent has claimed it, makes that task the tab's owner (`adoptDraftUserTab` in
`BrowserGuestManager`); the shell persisted for restore carries the task's id. The move is one-way:
an adopted tab is never moved back to the draft or to another task, and every other owner change is
still refused as a window, workspace, remote-session or session mismatch. Without this, the guest
survived the first Send but any later guest of the tab (after switching to another task and back,
or after a suspended tab is restored) was refused as `session-mismatch` and closed, so the task's
Browser tab stayed blank. Found 2026-10-10 by the row 1449 desktop run; unit test
`tests/browser-draft-tab-adoption.test.ts`.

## Opening links from conversations

Web links in messages, plans and tool cards (web search and fetch results) open by one rule,
`resolveMessageLinkOpenTarget` in `packages/ui/src/embeddedBrowserHelpers.ts`, applied by the
`useWebLinkRouting` hook:

- ⌘/Ctrl-click and the context menu's **Open in browser** always use the default (system) browser;
  the context menu's **Open** always uses the built-in browser.
- Local development addresses (`localhost`, loopback, private LAN ranges, `.local`) always open in
  the built-in browser, as before.
- Settings → Browser Use → **Open web links in** (`AppSettings.browserLinkRouting`):
  - **Default browser** (`"system"`, the default): other links open in the system browser. This is
    the behavior of earlier builds.
  - **Built-in browser** (`"built-in"`): the first time a link to a new host is clicked, a
    confirmation asks "Open <host> in the built-in browser?" with **Open in built-in browser**,
    **Open in default browser** and a **Remember for <host>** checkbox. Closing the dialog opens
    nothing. With the box checked, the choice is stored in
    `AppSettings.browserLinkRoutingHosts` (`{ "<host>": "built-in" | "system" }`, host is the URL's
    lowercased `host` including a non-default port, at most 500 entries) and later links to that
    host open without asking. Unchecked, the choice applies to this click only.
- The confirmation says why it asks: the built-in browser's manual tabs share one profile with the
  user's own sign-ins, and pages opened there are visible to agents only when the user lets a task
  use the shared profile (see "Browser profiles").
- Settings lists the remembered hosts with their choice and a **Forget** button per host; forgetting
  a host makes the next link to it ask again. Changing the mode keeps the remembered hosts; they are
  consulted only in **Built-in browser** mode.
- No network request is made to decide: the decision uses only the URL string and the settings.
  Links in the web client (no desktop platform) keep opening in a new browser tab.

Verification: `packages/ui/test/browserLinkRouting.test.ts` covers the decision table (modifiers,
context-menu choices, local addresses, both modes, remembered hosts with ports, invalid URLs), the
host key normalisation, the remembered-host cap, settings defaults and validation, and the
confirm-and-remember flow (`openWebLinkWithRouting`: remember, once, dismiss, a remembered host
never asking, a failed save still opening the link) with recording dependencies.

Observed 2026-09-29 in an isolated source-built app (offline mode on, scripted model on 127.0.0.1):
with **Built-in browser** selected, clicking a reply's link to `docs.orvlet-e2e.invalid` showed the
confirmation; with **Remember** checked, **Open in built-in browser** opened a Browser tab on that
URL (blocked by offline mode, `ERR_FAILED`) and stored `{"docs.orvlet-e2e.invalid":"built-in"}`;
a second click opened a tab without asking; Settings listed the site and **Forget** emptied the map.
The run found an "esc" hint on **Open in default browser** although Esc dismisses the dialog; the
hint is now hidden.

## Saved browser shortcuts

Recordable, replayable browser routines are specified in `specs/routines.md` (`SaveRoutine` and
`RunRoutine`): a task's browser steps are saved under a name with a project skill and replayed
later, each step approved again. The earlier URL-list storage (`browserShortcutsService`) is not
used by them.

## Verification

- `tests/standalone-browser-use.test.ts` covers default enablement, the plugin-toggle gate, approval
  metadata, text-only image degradation, the skill's text-only guidance, the settings copy and the
  import confirmation.
- `tests/browser-page-logs.test.ts` covers console level filtering, request
  recording from CDP events, failed-only and URL filters, header and URL credential redaction, body
  retention, caps and binary refusal. `tests/browser-task-profiles.test.ts` covers
  partition naming, the shared-profile decision, the partition allowlist and the release record.
  `tests/real-chrome-backend.test.ts` covers endpoint validation, launch arguments,
  per-task tab ownership and discovery descriptors against a fake CDP socket.
  `packages/ui/test/browserTabPartition.test.ts` covers that a tab keeps the partition it was
  created with.
- `packages/ui/test/responsiveBrowserViewport.test.ts` covers the responsive viewport: the rendered
  frame at the chosen CSS size (default 393 × 852), keyboard resizing on the right, bottom and left
  handles (1 px, 10 px with Shift, clamped to 320–3840 × 320–2160, no report when unchanged), and the
  zoom scale (fixed percentages, Fit inside the padded canvas and never above 100%, desktop zoom
  compensation of the guest layout).
- `tests/chrome-browser-data.test.ts` covers the cookie half of **Import Chrome sign-in state** on a
  fixture Chrome profile (a real schema-24 `Cookies` database in a temporary folder): v10 cookies
  decrypted with the Safe Storage secret (host digest removed), plain cookies, the Electron cookie
  details (URL, domain or host-only, path, secure, HttpOnly, SameSite, expiry, a long expiry for
  session cookies), a cookie that cannot be decrypted skipped and reported, a denied Keychain request
  stopping the whole import before site data, a missing profile, and **Clear browsing data** (cache
  only or everything, and a failure). The Safe Storage secret comes from the test and the Electron
  session is a recording stand-in; the user's Chrome profile and Keychain are never read. Not
  covered: the site-data (LocalStorage) half, which starts the Chrome binary on a copy of the profile.
- `tests/browser-profile-import.row3215.test.ts` and
  `packages/ui/test/browserProfileImportSettings.row3215.test.tsx` cover row 3215 on synthetic
  fixtures (`tests/fixtures/safari-cookies.binarycookies` and temporary SQLite databases, never
  reading the owner's browser data): Safari `Cookies.binarycookies` multi-page parsing, Firefox
  `profiles.ini` discovery and `cookies.sqlite` import, skipping Chromium `partition_key` and
  Firefox partitioned `originAttributes` rows and reporting the skipped count, macOS `EPERM`
  Full Disk Access classification and Settings guidance (`Open System Settings`), `allowCookieImport: false`
  across all sources, and explicit `win32` / non-macOS Safari unsupported-platform refusals.
- `tests/browser-tab-recovery-privacy-clear.test.ts` covers the supervised tab recovery records
  under **Clear browsing data**: through the real IPC handler and a real record file, Clear cache
  keeps them; Clear all leaves no recovered URL (shell, navigation entry or quarantined copy) on
  disk; a task release drops only that local task's records, not another task's or a remote
  session's with the same id, and stops recording the task.
- Scraping a rendered page with the in-app browser and `WebFetch` in one desktop task is the
  web-scraping acceptance in `specs/computer-use.md` (Acceptance 14,
  `scripts/acceptance/computer-controller-web-scraping.mjs`): `domSnapshot()` and locator reads of a
  loopback page, then `WebFetch` on a public page, compared with known values.
- The manual end-to-end check uses an isolated profile and a detected local runtime. Ask the agent
  to open `https://example.com`, report the heading, follow its link and report the new page title.
  The check passes when approvals appear under "Ask before changes" and the Browser pane shows the
  pages. Tiny models (about 1B parameters) are expected to fail this multi-step task.

## JavaScript dialogs in the built-in browser (row 2599)

Main is the single dialog owner for agent tabs. The guest preload's synchronous bridge serves the
user path only (guests bound as `browser:` tabs); for agent tabs it reports not handled and the
page's native dialog opens under Chromium. `BrowserGuestManager` (`setupDialogTracking`) records
`Page.javascriptDialogOpening` in `pendingDialogs`; the agent reads it with `getDialog` and answers
with `handleDialog` (`Page.handleJavaScriptDialog`). While a dialog pends for a tab, the
command-level CDP idle release is skipped, so an idle detach can never dismiss it before
`handleDialog` answers (tab close and guest teardown still detach). Nothing in the product
auto-dismisses or auto-accepts a guest dialog: an unhandled dialog blocks the page's script until
the agent answers, the tab closes, or the guest is torn down.

A minimal Electron 41 probe (2026-11-04) proved the guest holds such dialogs: in a `<webview>`
guest with the same preferences and preload fallback, `Page.javascriptDialogOpening` arrives with
`hasBrowserHandler: true`, the page stays blocked, and `Page.handleJavaScriptDialog` answers it,
whether the confirm is triggered by CDP input, `executeJavaScript`, the window is hidden, or the
guest is captured while the dialog pends. The auto-dismissal seen in real-app fixture runs
(`Page.javascriptDialogClosed` with `result=false` about 300 ms after opening) came from the test
driver, not the guest: Playwright's Electron driver attaches its own CDP session to the guest
target and auto-dismisses dialogs on pages that have no `dialog` listener. The fixture had a
listener only on the host window's page, so the guest page's dialog was dismissed by the driver
before the agent could answer. The fixture
`tests/fixtures/browser-tabs-dialogs-frames.row2599.mjs` therefore registers a `dialog` listener
on every current and future driver page (host and guest targets) that records the event and never
answers it; the app remains the only answerer, through `getJsDialog`. Any other second CDP client
attached to a guest can dismiss its dialogs the same way; that is a property of the extra client,
not a product behavior.

## Video recording status

- `tab.recording.status` of a recording that stopped without a user cancel says why: a `cancelled`
  job carries `error` with the reason (for example `browser guest renderer replacement`, `tab
  closed`, `turn ended`, or the surface invalidation message) instead of a bare `cancelled`.
- **New agent tabs settle before use.** `newTab` returns only after the new guest's initial
  `about:blank` has finished loading (bounded to 5 s, cancellable). "Finished" means the guest has
  started a document (its URL is no longer empty, or `dom-ready` fired) and is not loading: a guest
  that has not yet begun its first load also reports not loading, which alone does not count. A navigation started before that
  crashed the guest renderer (SIGSEGV) in a real app run on 2026-09-29; the side pane then showed a
  blank replacement guest and any recording on it was cancelled with `browser guest renderer
  replacement`. A guest renderer that exits is logged with its reason and exit code.
- **Duration.** Chromium's MediaRecorder writes a live WebM without a length. When a recording
  completes, the measured capture time is written into the WebM's Segment Info as its Duration
  (`webmDuration.ts`; nothing is re-encoded), so players show the length and can seek. A file that
  cannot be edited safely is left as recorded: the editor reads only files up to 2 GiB, accepts a
  TimecodeScale of at most 8 bytes, and refuses any element whose declared size runs past the file
  or past its parent. The edited file is written to a temporary name beside the recording and
  renamed over it, so an interrupted write never leaves a damaged recording.
- **Presentation.** A completed recording is a workspace file; the agent presents it with
  `present`, and opening it plays it in the side pane's media preview.
- Verified by `tests/browser-recording-status.test.ts` (a recording stopped by the end of the turn
  reports `turn ended`), `tests/webm-duration.test.ts` (Duration added to a live WebM; ffprobe reads
  it on a real live WebM) and, in the real app, `tests/fixtures/browser-recording-ui.mjs`
  (`scripts/verify-browser-recording-ui.mjs`): a scripted model records a local page in a new agent
  tab with a click and a scroll, the VP8 WebM (640×360, 54 frames, 3.6 s) changes from the light page
  to the dark page after the click, `present` shows it and it plays in the side pane.

## Focus-preserving acquisition (row 1444, first increment)

### Browser tab residency

Main retains at most 32 logical browser tabs per window and closes the least recently active
unprotected tab when over the limit. Capture protection is derived from Main-owned screenshot
requests, unresolved native captures, cancelled screenshots whose backend has not settled,
recordings, and picture-in-picture leases. Chromium's aggregate `isBeingCaptured` flag is not
capture authority because focus emulation also increments that counter. Every protection starts
before the owned work and ends only when that work settles; cancelled work cannot release newer
work. Renderer residency reports own selected and visible state. Once a current renderer report
exists, a repeated guest attachment cannot overwrite it; attachment visibility is only a bootstrap
hint. Selected or visible tabs and active operations, capture, audio, media, loads and downloads
remain protected. Owner/workspace/remote/browser generation checks remain unchanged.

Main remains the only owner of browser processes, guests and operation leases. The renderer's
existing side-pane state owns selection. A BrowserViewReady notification admits or updates the
matching tab shell without selecting it or opening the side pane. Files, Changes, and other
selected panes remain selected during ready admission, including reuse of a matching ordinary
user Browser shell. Existing
force-mounted browser surfaces attach the guest while inactive; screenshot surface preparation
remains temporary and must not change selection.

Ready notifications cannot overwrite an existing controlled shell belonging to a different
workspace identity, remote session, task or browser ID. An older browser generation is ignored
without mutating selection, partition or operation metadata. A newer generation of the same
owner may update that shell. Duplicate current ready events are idempotent. Newly acquired shells carry a deferred-selection
marker in that same tab state. Region fallback skips them when no explicit active ID is present, including
an otherwise empty lower region or closed pane. Existing explicit active IDs always win. The marker is retained on ready updates and after
selection; it affects only absent-selection fallback. Ordinary user actions, including closing
an active tab and selecting its neighbour, keep their existing behavior.

When the user explicitly opens a collapsed side pane with no selected tab in the current
workspace, remote session and task, the existing pane state selects its most recently admitted
matching agent browser tab. This user action may select that shell even though automatic region fallback
skips it. An existing selection for the current scope is preserved; tabs belonging to another
workspace, remote session or task are never selected. Acquisition notifications themselves still
neither select a tab nor open the pane.

Browser visibility continues through the existing visibility event helper: it only
selects an already mounted shell with the same workspace, remote session, task, browser ID and
generation. A late visibility event does not recreate a closed tab. Acquiring a browser does
not imply that a check passed or produce a new verification record.

The acquisition helper does not change Main resources, tool permissions, CommandInbox ordering or
turn-end release. The successor below adds immutable check records and an explicit native human
Reveal signal; automatic acquisition and agent resource notifications preserve the selected pane.
Full row acceptance still needs the actual local-page Electron journey while Files/Changes remains
selected, recorded failure/success, stale Reveal refusal and Stop/error/navigation/teardown coverage.

## Immutable browser checks and human Reveal (row 1444 successor)

`tab.verify(label, expression)` executes a boolean page predicate through the existing evaluate
command and normal tool approvals. The native browser authority records the actual checked URL,
label, boolean outcome or failure, task, workspace identity, remote session, turn, tab and browser
generation. A non-boolean result is an error, never a successful check. Navigation, replacement,
cancellation or changed ownership during the check prevents a current-resource reveal capability.
No page visit or screenshot is promoted to a passed check.

The Local Host's Node REPL handler captures only real transport receipts for the current tool
context. It overwrites the reserved browser-verification metadata after agent code runs; calls
to nodeRepl.setResponseMeta cannot fabricate a verification card. The bounded copied receipts
are persisted in the ordinary tool output, and their recorded URL/outcome/run never follow live
navigation. A browser card displays the actual check and failure as plain data and uses existing
semantic controls. It cannot start another check, navigate, claim a user tab, or approve a tool.

Reveal is a human button. The card rechecks the current task, canonical workspace identity
(`workspaceIdentity?.trim() || workspacePath`) and remote session through the existing artifact
owner context; missing/currently different ownership disables it. It invokes IPlatformService
with the recorded run and receipt. Main validates the signed capability and exact current native
resource/document/owner/browser generation before selecting that existing tab. Stale, tampered,
closed, navigated, replaced, or wrong-run requests return a visible refusal and do not navigate,
claim, recreate or focus another tab. Application restart invalidates native capabilities while
persisted checks remain readable.

A claimed user Browser shell records only the native browser ID and generation admitted by ready,
keeps its ordinary shell/guest and selection, and may be selected by the matching human Reveal.
The renderer platform bridge forwards Reveal only when the preload capability is available.

The renderer reveals only a native visibility notification explicitly marked human-reveal.
Agent activation, claim, viewport and attach notifications keep their native resource behavior
and no longer reveal the selected user pane. User tab clicks remain ordinary explicit selection.
The same owner and generation checks guard the notification, so a reply that arrives after the
user switches task cannot reveal the old task's browser in the current pane. Main owns native
resource capabilities; persisted task evidence belongs to the Local Host output.

This successor adds no process harness, whole-turn lock, permission bypass, hidden retry or
network call. Existing browser command cancellation, turnEnded and teardown release paths stay
unchanged. Synthetic/mounted integration verifies the path; actual local-page Electron and Stop
acceptance remains a separate operator gate. Historical checks without these receipts render
as before; no historical screenshots or claims are relabeled verified.


## Attention supervision (row 1531)

A supervised browser session is explicitly selected by the user for one task session in one
window. From enrollment on, a sensitive browser step of that session runs only while the user's
trusted attention is on it: the owner window is focused and neither minimized nor hidden, and
the step's tab is the selected, visible tab of the pane, on the document revision the user last
validated. Leaving (window blur, minimize, hide or close, another tab selected, the tab closed,
a navigation the agent did not dispatch, the run ending, process restart or agent reconnect)
latches a pause that only the human Resume control releases, after the current destination and
document are revalidated. A tab or window focus change is never approval and never resumes.
While a session is already paused, a further departure keeps the first pause reason until Resume:
one window departure reports several native events (macOS emits minimize, then hide, then blur),
and the bar must name the first cause rather than whichever event arrived last.

The Local Host browser/task command owner is the single owner of enrollment, pause/resume and
attention leases. Main supplies trusted facts and enforces the lease at actuation; the renderer
only displays state and forwards the user's deliberate control. Ordinary tool approvals and
CommandInbox admission ordering run before attention admission and are unchanged: attention can
only hold an already approved step, never approve one. Supervision, screen monitoring and
ordinary tool admission remain separate controls. A model monitor's advisory result is not
attention and not permission.

Sensitive commands are the steps that act on a page or change where it is (navigate, back,
forward, reload, click, type, press, keypress, fill, select, check, drag, evaluate,
handleDialog and the equivalent page-mutating Playwright locator/script actions). Reads
(state, screenshots, snapshots, element facts, logs), waits, scroll/hover pointer moves, tab
bookkeeping and the zero-secret credential request are not held: they have no external effect
and the pause must not blind the agent to where it is.

The validated attention lease binds the window, the canonical workspace identity
(`workspaceIdentity?.trim() || workspacePath`), the remote session, the task session, the run,
the tab and the document revision (the guest generation plus Main's native navigation
counter). A missing, stale or page-supplied attention signal never authorizes an action: only
Main's native window state, the pane's selected tab and Main-observed navigation revisions
count. Page content, URLs read from the page and renderer claims are never attention facts.

Admission holds a sensitive step with `attention_pause_requires_user` (no side effect, the
message names the human Resume control and says a tab or window change is not approval) while
paused or unattended, and with `attention_resume_stale` when the dispatch's workspace or
remote binding no longer matches the lease. Main rechecks the lease at actuation against live
facts it reads itself: a delayed click whose document revision changed is refused with
`attention_resume_stale`, the step is not done, the session pauses again on `page-changed`,
and nothing is retried automatically. A cancelled or timed-out held step reports no side
effect and is never replayed. The agent's own dispatched step moving the page is that step's
effect, not a pause: the in-flight step suppresses the navigation pause and its settlement
advances the lease to the document it established.

The run is part of the binding. A run that ends pauses its session (`run-ended`); a run that
appears without its predecessor ending is a reconnect and pauses as well. Main persists no
attention state: restart drops live attention and restored enrollments resume paused with
reason `restart` until the user resumes. Unenrolling returns the session to ordinary admission.

The supervised tab survives a restart. Main keeps a tab recovery record
(`browser-tab-recovery.json` under the app's user data directory: tab id, owner window binding
cleared, workspace key, remote session, task session, origin, last URL, title and navigation
entries) only for agent tabs of local task sessions the Local Host reports as enrolled; Main
learns this from the owner's state reports and uses it for nothing else. No other tab gets a
record. A tab in a temporary signed-out session never gets one (its task's temporary session is
checked before the first write and its guest's session again at attach, which drops any earlier
record), so a restart never resurrects a temporary tab. Stop supervising removes the session's
records and closing the tab removes its record. **Clear all browser data** removes every record
(and the quarantined `browser-tab-recovery.json.corrupt-*` copies of a damaged file, which hold old
URLs too), so a restart after it restores no tab; a failure there makes the clear report failure.
A tab that is still open and supervised is recorded again only when it next changes. **Clear
cache** keeps the records. Archiving or deleting a task (the Local Host's task release, which also
releases its browser profile) removes that local task's records and stops recording it; records of
other tasks stay. After a restart, when the renderer shows a task
session it asks Main once (`BrowserViewRestoreTabs`) for that session's recovered tabs; Main
recreates each as a suspended shell under the same window, workspace key, remote session, task
session, tab id and origin, and the pane lists it as a suspended agent browser tab that mounts
when it becomes the pane's shown tab (the user selects it or opens the pane on it) and reloads its
last page. While Main restores a guest, the fresh webview's own about:blank reports never replace
the URL being restored, and a webview keeps the source it was created with when the restore
finishes, so the restored page is not navigated blank. The first in-app browser command of the same
task session in the same window and workspace adopts a recovered agent tab into the Host's
current browser identity (browser id and generation), so the agent's `tabs.get(id)` finds the
tab it was working in; a command of any other task, workspace, remote session or window never
adopts it. Recovering, listing, selecting or loading the tab is never approval: the enrollment
stays paused (`restart`) and a sensitive step is held until the user's Resume names the restored
tab and the destination its bar displays.

Remote sessions have no trusted native attention signal, so supervision of a remote session is
visibly unavailable (`remote-session`) and its commands keep ordinary admission; no remote
signal is fabricated. The user's Chrome (`specs/browser-use.md`, "Your Chrome") has no
Main-verified window, tab or document facts: a sensitive step of an enrolled session that
targets it is held by the owner, and Main refuses a leased step there, with
`attention_pause_requires_user` and no side effect. A missing attention signal likewise reports
`attention-signal-missing` instead of acting. The paused bar shows the live destination Main
reads (tab, URL, title) and the pause reason; while paused, each control request's live facts
refresh that destination for the session's selected tab (after a restart the owner knows none
until then), and facts never resume. Resume names the pause it answers and the destination the
bar displayed, and releases only when the live tab is that tab on that destination with a
readable document. Resume never steals focus.

After a leased sensitive step acts, Main lets the top-level load that step may have started
settle (a short grace for the navigation to begin, then at most eight seconds until loading
stops) and re-states the tab's document before the result reaches the owner, so the step's own
navigation advances the lease instead of latching `navigation`. Nothing on the page can
shorten, extend or fake this; it reads only Main's loading state.

The pane's supervision bar (`BrowserAttentionSupervisionBar`, test id `browser-attention-bar`
with `data-attention-state` off/watching/paused/unavailable and `data-attention-reason`) only
displays the state Main pushes and forwards the user's deliberate choices: **Supervise this
session** (`browser-attention-supervise`), **Stop supervising** (`browser-attention-unenroll`)
and **Resume supervised session** (`browser-attention-resume`). Main resolves the session's
selected tab itself at enrollment; a renderer tab claim is never trusted. Enrollments persist
per Host (`browser-attention-supervision.json` under the data root) without leases, pauses or
destinations. Acceptance: `tests/browser-attention-supervision.test.ts`,
`tests/browser-attention-actuation-row1531.test.ts`,
`tests/browser-attention-guest-manager-row1531.test.ts` and the real-app fixture
`tests/fixtures/browser-attention-supervision-row1531.mjs` (focus-sensitive; one app at a time).

## Private-path admission for explicitly approved page predicates

Private-state path admission and per-site grant eligibility are separate pure checks. A supported
browser cell using the exact shipped bootstrap may call `tab.verify(label, expression)` or
`tab.evaluate(expression)` with literal string arguments through ordinary high-risk approval.
Passing the private-path check never approves a tool call, grants a site, changes a permission mode,
or skips project deny/ask rules. Both APIs remain ineligible for per-site grants; the existing broker
continues to refuse page-script commands during site-granted execution.

The private-path proof reuses the same structural analyzer and constrained readonly bootstrap import.
Its only additional calls are direct `verify` with exactly two literal strings, or direct `evaluate`
with exactly one literal string. Malformed arity, host-derived expressions, unsupported host imports,
forbidden globals, computed member access and bootstrap-binding reuse still fail closed. Page predicates
are guest expression strings, never executed by the host proof. Actual string values and every extra
argument retain private-path, symlink, budget and stale-workspace checks. Ownership, CommandInbox,
browser session/turn/generation, domain policy and runtime tool approval are unchanged.

The private-path proof also recognizes direct `browser.user.openTabs()` with no arguments,
`browser.user.claimTab(id)` with exactly one nonempty literal string ID, and readonly access to
`browser.generation`. These remain ordinary explicitly approved operations, never site-granted
operations. Extracted user objects or methods, computed access, object/dynamic claim IDs and calling
`generation` are not classified by this proof. Normal broker ownership and permission checks still
apply; recognizing a call does not manufacture a tab or ownership identity.

An explicitly approved browser observation may preserve its bounded polling by using only the exact
awaited shape `await new Promise(resolve => setTimeout(resolve, milliseconds))`, where the callback
is the unchanged single parameter and milliseconds is an integer literal from 1 through 1000.
The proof accepts no arbitrary timer callback, extra timer arguments, timer aliases or general timer
reference, host-derived delay, interval or immediate. Existing `Date.now()` and tool execution
timeouts remain unchanged; the child fixture retains its actual five-second deadline and 100ms delay.
The per-site inspector continues to reject timers and user-tab operations.

## Human Reveal after verification turn completion (row 1444 successor)

A completed check's explicit human Reveal remains available after normal successful turn cleanup
while the owning task, canonical workspace, remote session and exact checked native document remain
unchanged. Its signed authority permits selection of that resident resource only; it does not grant
agent commands, extend an input lease, reclaim an ordinary user tab, navigate or recreate a guest.
Normal turn cleanup still aborts pending requests, releases recordings/CDP and returns claimed user
or deliverable tabs to their ordinary human ownership. Pending cancelled checks have no usable token.

The same cleanup path runs for normal success and Stop. A check already completed against a still
valid document may be explicitly revealed by the human after either cleanup; this never restarts the
stopped agent or restores agent ownership. Receipt data remains immutable. A released human tab may
accept its signed recorded browser binding only when its current window/task/workspace/remote owner,
native resource epoch, document and signature still match. A new native claim revokes earlier human
capabilities even if it uses the same guest and URL. New admitted runs against the resource, navigation, resource replacement,
closed/destroyed/loading tabs, changed or foreign ownership and process restart remain fail-closed.
The native human visibility notification carries the signed recorded binding solely for selecting the
existing shell, while the native user ownership and agent command admission remain unchanged.

The source acceptance includes completed-successful-turn to actual human Reveal for both ordinary
claimed user shells and controlled tabs, with normal command ownership release and stale refusal.
Real Electron acceptance and all integrator gates remain required before full row qualification.


### Official Node REPL verification display transport

Worker authority controls use the stock Host bundle builder in an owned temporary directory, so they exercise the production worker module rather than relying on TypeScript loader mappings propagating into a worker. CPU broker fixtures remain separate from real Electron browser acceptance.

Each active official Node REPL MCP call owns a bounded collection of browser verification receipts received from the validated Host broker response. A receipt must match that call's real session and turn. The collection copies immutable receipts, ignores duplicate verification identities, and closes when the call completes or aborts; a late continuation cannot append to a later call. It records at most twenty receipts and reports overflow without accepting additional ones.

The official host publishes that collection through MCP `_meta` after all untrusted JavaScript, structured-result and embedded-result metadata merging. Reserved verification and overflow keys are always overwritten, including for a call with no real checks. Logs, returned JavaScript values and agent-written response metadata are never display authority.

The executor projects these receipts only for `node_repl/js` registered as an actual Host-supplied built-in server. A user-configured server with the same name, an external server or a similarly named tool cannot obtain this origin flag from annotations or response metadata. The original direct core tool route remains supported through its trusted response metadata. Projection validates every receipt with the existing runtime schema and persists canonical display metadata, so live rendering and cold replay share the same evidence.

Completed work history remains collapsible. The user expands its ordinary work-history control to see recorded checks; fixture acceptance must do the same, without changing task ownership, the selected side pane or unrelated user tabs. Reveal still requires the original exact owner, generation, receipt and live-resource checks. This transport repair changes no grants, approvals, browser commands or user configuration.

#### Parent-worker receipt authority

The stdio Node REPL worker can execute agent JavaScript and send arbitrary parentPort messages. Worker result properties, including purported trusted receipt fields, are never receipt authority. The parent Host owns a per-call broker proxy and collector outside the worker realm. It replaces the worker's original broker socket/token environment with proxy credentials, validates the exact admitted runtime scope/session/turn, forwards commands to the original broker without changing native admission, and records only correlated schema-valid responses from that original broker. Completion/abort closes the parent collector and proxy before presentation; late responses and forged first worker results cannot add checks. Any observational worker instrumentation is excluded from authority.

## Recorded browser verification actions and secret presentation

A tool row remains the sole source of recorded browser verification evidence. Before display-only
secret projection, the existing canonical evidence reader validates and freezes its action receipts.
The renderer carries those receipts separately from the masked node; it never sends a masked
capability or masked scope field to Main. Presentation continues to use only the selected masked
or explicitly revealed display projection. Show/Hide changes presentation, not action identity.

Each visible check is paired by verification ID with its source-validated action receipt. A missing
pair disables Reveal. The card uses the action receipt only for ownership matching, capability
availability and the existing native request; labels, URL, message and recorded details remain the
display receipt. Main's current window, task, workspace, turn, generation, document and signed
receipt checks remain authoritative. No persistence, approval, permission, navigation, broadcast
or native routing changes are introduced. Capability values are never rendered as card text.


### Claimed human tab compositor admission

Claiming a human Browser tab preserves the existing guest, the human shell's frozen task owner,
its persisted viewport preference and the user's selected pane. Main retains the native user
owner separately from the active execution owner. The live execution lease alone may request a
temporary compositor surface for that exact claimed guest; this does not reveal or activate it.

A prepare event for a claimed human tab carries its original shell session identity, derived by
Main from the native user owner, alongside the unchanged execution session, browser generation,
request and guest identities. The renderer may compose only the exact existing human shell in
the same workspace and remote scope. It must not substitute a tab by ID alone, overwrite shell
ownership, accept an unclaimed or closed tab, or treat an old release as the current request.
The coordinator validates the original shell identity in ready acknowledgements and lease
grouping together with all existing execution, sender, viewport and guest checks.

During preparation, the existing HumanBrowserView is retained and temporarily composed using
the existing background surface style and public prepare/ready/release path. Input and
accessibility remain disabled for that background surface. Release, cancellation and timeout
restore its normal rendering without changing selected Files or human display preferences.
The event is a transient Main authority statement, never persisted as another task owner or
accepted from an agent result. Ordinary tool approvals and site permissions remain unchanged.

## Structure-first page observation, pixels on request (row 1995)

Product rule: the agent's default way to look at a page is a compact, bounded **structural outline**, not
an image. A screenshot, an element image or a rectangle is fetched only when the agent asks for it.

- **`tab.outline(options?)`** returns `{ url, title, text, refs, itemCount, truncated, chars }`. It is built
  on the existing `snapshot` command, so it adds no new browser capability: the same Browser Use cell
  approval, per-site grant, origin rules and (for the user's own Chrome) opt-in boundary apply, and the
  snapshot's existing masking of password, card, one-time-code and similar field values is kept. `text`
  has one line per meaningful node (role or tag, `[ref]` for elements the agent can act on, accessible
  name, visible text, link target, field value, `disabled`/`checked`), indented by depth. Nodes without a
  role, name or text are dropped, and repeated text is not printed twice. Bounds: at most `maxItems` lines
  (default 120, 1-500) and `maxChars` characters (default 4,000, 500-20,000); each line is cut at 160
  characters. `truncated` is true when the page had more. `refs` lists `{ ref, role, name }`; a ref is valid
  until the next outline or snapshot of that tab, as for `snapshot`. `viewportOnly: true` keeps only what
  is visible in the viewport. `tab.snapshot()` is unchanged and remains the full-detail call (selectors,
  XPath, rectangles).
- **Pixels on request.** `tab.screenshot({ ref })` returns the image of one element, `tab.screenshot({ clip })`
  one rectangle, `tab.screenshot()` the viewport and `fullPage: true` the page. A call that combines `ref`
  with `clip` or `fullPage` is rejected. Nothing returns an image unless one of these is called.
- **No automatic image.** No browser command marks the turn for the end-of-turn screenshot: read-only
  structural calls (`snapshot`/`outline`) never did after this row, and acting commands (navigate, click,
  type and the others) no longer do either (row 1995 close-out). Pixels reach the turn only through an
  explicit `tab.screenshot(...)` call.
- **Low-memory headless mode.** The managed headless Chromium of `--browser-use=headless` launches with
  `lowMemory` on: one renderer process, no GPU, no extensions or background networking, a 256 MiB script
  heap cap, and `--disable-dev-shm-usage` on Linux only (macOS has no such limit). The adapter option
  `lowMemory: false` restores the plain flags. Hosts without a Chromium executable behave as before
  (the launch error names the missing browser). The user's own browser and the desktop built-in browser
  are not launched by this code and are unaffected.
- **Chromium sandbox (row 3059).** The managed headless Chromium runs with Chrome's sandbox on
  (Playwright's `chromiumSandbox: true`). It is turned off only when
  `ORVLET_MANAGED_BROWSER_SANDBOX=0` is present in the environment the Orvlet server process was
  started with (the adapter's configured `env`, never a variable an agent sets through a task's
  terminal or shell-environment policy). Chrome's sandbox cannot start as root: when the server
  process runs as root and the sandbox is on, the managed browser refuses to launch with a message
  naming both remedies (run Orvlet as a non-root user, or set the variable in the server's
  environment); nothing is launched. The user's own browser and the desktop built-in browser are
  unaffected.
- State ownership: nothing is stored; the outline is computed per call from the page, in the browser
  adapter and the CLI facade. No network use beyond the page the agent was already allowed to read.
- Acceptance: on a local fixture page the default outline is a small fraction of the tokens of a screenshot
  or of the full snapshot (numbers in the receipt); an element or rectangle image is returned only when
  requested; a long page is cut at the bounds with `truncated: true`; secrets stay masked;
  `lowMemory` adds the documented flags and `false` removes them.
- Verification: `apps/orvlet-cli/packages/core/test/browser-outline-row1995.test.ts` and
  `apps/orvlet-cli/packages/adapters/test/managed-browser-low-memory-row1995.test.ts`. Not exercised: a
  real agent loop and the user's own Chrome.
- Verification (row 3059 real launch): `node --import tsx
  tests/fixtures/managed-browser-sandbox-real-launch.row3059.mjs <out dir>` runs the production
  adapter in child server processes against a loopback page and reads sandbox engagement from the
  launched processes (`--seatbelt-client` present and `--no-sandbox` absent by default; inverted
  for the server-env opt-out; CDP `SystemInfo.getProcessInfo` pids cross-checked against `ps`),
  plus the root refusal. Unit coverage:
  `apps/orvlet-cli/packages/adapters/test/managed-browser-sandbox-row3059.test.ts`.

## Preview picker isolation, shadow-root picking, input pause, offscreen focus emulation and POST popup preservation (row 3292)

Interactive element picking, automated browser commands and popup form submissions in the built-in
browser enforce the following isolation and reliability boundaries:

- **Recursive open shadow-root picking (`pickElementAtPoint`)**: Document hit-testing retargets
  shadow content to its host, so interactive picking (`webElementPickerScript.ts`) and CDP
  `elementInfo` / `snapshot` page scripts (`browserCommandScripts.ts`) recursively descend into
  open `shadowRoot` trees using `elementsFromPoint` filtered to `scope.contains(candidate)` (closed
  shadow roots remain opaque). Selector, XPath, accessible-name and nearby-text builders traverse
  open shadow boundaries cleanly via `ShadowRoot.host` / `getRootNode()`.
- **Closed-shadow-root picker overlay & bounded PageWorld context bridge**: The interactive web
  element picker mounts its highlight box and inspector popover inside a `mode: "closed"` shadow
  root host (`data-orvlet-web-element-picker="overlay"`, `pointer-events: none`) so page CSS and
  page scripts cannot restyle, read or intercept the picker UI. The embedded browser guest preload
  (`embeddedBrowserJavaScriptDialog.ts`) installs a bounded main-world context extractor via
  `contextBridge.executeInMainWorld` that returns sanitized primitive-only component metadata
  (never DOM nodes or React fibers) and falls back cleanly if a page stalls or throws.
- **Pause relayed agent `Input.*` actuation while human element picking is active**: While the user
  is actively picking an element or page-annotation target in `UnifiedBrowserView`, the renderer
  notifies Main via `PlatformChannels.BrowserViewSetHumanPicking` (validated against the IPC sender
  window and automatically cleared on picker end, unmount, tab detach or tab close). Main's
  `BrowserGuestManager` enforces the pause gate right before CDP `Input.*` actuation
  (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`,
  `Input.dispatchTouchEvent`, `Input.imeSetComposition`), refusing agent input with a clear error
  while leaving read-only inspection (`getState`, `snapshot`, `screenshot`) and other tabs unaffected.
- **Offscreen focus emulation & cross-site iframe pointer routing**: While an agent command or
  capture runs against a hidden or offscreen guest, Main enables
  `Emulation.setFocusEmulationEnabled({ enabled: true })` for the active command lifetime and clears
  it once active commands finish, so hidden guests still paint frames and emit focus events without
  preventing background throttling when idle. A selected pane is still hidden if its owning
  window is hidden, minimized, or presented transparently for capture. Resolve visibility before
  temporary presentation. Restore an idle debugger attachment before enabling focus, and avoid
  reattaching solely for release. Human picking still has priority over agent input.
  When a Playwright locator clicks, double-clicks or
  toggles a target inside a cross-site child frame that owns a dedicated CDP session, pointer
  events route directly to that child frame's CDP session at frame-local coordinates instead of
  relying on visible-window compositor hit-testing on the top page.
- **`POST` popup payload preservation**: In `attachEmbeddedBrowserWindowOpenHandler`
  (`embeddedBrowserWindowOpen.ts`), when an allowed `http:` or `https:` popup request carries a
  `postBody` (`target="_blank"` form submission), Main preserves the POST payload in-place by
  calling `guestWebContents.loadURL(url, { postData, extraHeaders })` with CRLF-sanitized
  `content-type` (and `; boundary=...` when present) instead of dropping the body into a `GET`
  `OpenBrowserUrl` tab or external browser launch. Partition, owner and temporary-session isolation
  stay unchanged.

Verification (CPU-only): `packages/desktop/test/browserPreviewHardening.row3292.test.ts` and
`packages/ui/test/browserElementTools.test.ts` exercise recursive open shadow-root picking,
closed-shadow-root overlay isolation, bounded PageWorld extraction, human-picking `Input.*` pause
refusal & cleanup, offscreen focus emulation lifecycle, cross-site frame-local pointer routing and
POST popup preservation (including CRLF header sanitization and disallowed-URL refusal). Real
Electron rendering, hidden OS windows and cross-origin OOPIF sites remain a separate runtime gate.

## Desktop polish controls

Browser and Browser Use tab menus expose Reload tab and Duplicate tab independently when their owning caller supplies the respective action. Actions receive the selected tab identity. The side pane panel supplies both actions for every Browser and Browser Use tab: **Reload tab** reloads that tab's guest page (the window event `orvlet:browser-tab-reload` carries the tab id and only the matching browser view reacts), and **Duplicate tab** opens a new Browser tab on the selected tab's current address (the last address the view reported, else its initial address). Neither action touches another tab's history or profile partition.

## Native macOS unprivileged embedded browser-guest boundary (OrvletMac, MAC-16)

In `OrvletMac` (`specs/macos-native-swiftui-wkwebview-shell.md`), embedded browser guests and remote workspace entry points are gated behind narrow runtime capabilities and an unprivileged guest controller (`packages/web/src/nativeMacBridgeBrowserGuest.ts`):

- **Narrow runtime capability gating (`packages/web/src/main.tsx`):**
  - Ordinary browser web clients (`isMacDesktop === false`) always keep `supportsEmbeddedBrowser={false}` and `allowRemoteWorkspace={false}`, regardless of server capability hints.
  - Inside `OrvletMac` (`isMacDesktop === true` on an exact `http://127.0.0.1:<port>` loopback origin), `supportsEmbeddedBrowser` is enabled only when the native Mac bridge explicitly advertises the Swift browser-guest primitives (`browserGuestCreate`, `browserGuestNavigate`, `browserGuestDestroy` or `capabilities.embeddedBrowser` / `capabilities.browserGuest`). `allowRemoteWorkspace` is enabled only when the narrow remote-workspace runtime capability is present (bridge capability or authenticated native-Mac host capability) and never on non-loopback origins.
- **Strict URL and scheme allowlist:** `browserGuestCreate` and `browserGuestNavigate` allow only `http:` and `https:` URLs with no ASCII control characters, no backslashes, and no embedded credentials (`user:pass@` or empty `@` authority). Disallowed schemes (`file:`, `javascript:`, `data:`, `blob:`, `about:`, `orvlet:`, etc.) and the workbench's own loopback Host origin (including loopback aliases `127.x.x.x`, `localhost`, `*.localhost`, `[::1]`, and `0.0.0.0` targeting the workbench Host port, or any loopback host when the workbench origin is unknown) are refused before invoking the native bridge.
- **Isolated data store and zero bridge access:** Each guest runs in an `"ephemeral"` (default, non-persistent) or isolated `"per-site"` profile (`profileId` derived strictly from the validated origin or guest id), never the workbench WebKit data store. Every `browserGuestCreate` payload sets `workbenchBridgeAccess: false`, `shareWorkbenchCookies: false`, and `defaultPermissionPolicy: "deny"`; embedded guests receive zero access to `window.__orvletMacBridge`, `webkit.messageHandlers.orvletMac`, or the workbench `orvlet_lite_token` session cookie.
- **Owner-window and document-generation fencing:** Every guest and operation is fenced by `{ ownerWindowId, documentGeneration }`. Commands from a changed owner window, a superseded document generation, or after controller teardown are rejected (`stale_owner`, `stale_generation`, `disposed`). If ownership, generation, or disposal changes while a `browserGuestCreate` call is in flight, the controller immediately issues best-effort `browserGuestDestroy` cleanup and returns the stale failure instead of adopting the guest.
- **Default-deny permission gate:** Requests for `camera`, `microphone`, `geolocation`, `notifications`, and `downloads` fail closed (`denied_by_default`) unless an explicit permission gate approves the fenced request for an active guest on a validated origin.
- **Fail-closed fallback:** When the Swift guest primitive is absent or rejects as unknown/unsupported, controller operations return `{ ok: false, reason: "unsupported" }` cleanly without throwing or exposing privileged surfaces.

Verification (CPU-only): `packages/web/test/macNativeHostParity.test.ts` exercises runtime capability gating (plain web vs `OrvletMac` with and without narrow capabilities), URL/scheme/workbench-origin/credential blocking, ephemeral and per-site isolation payloads, owner-window and document-generation fencing (including in-flight races and teardown cleanup), default-deny and explicit-approval permission gating, and `{ ok: false, reason: "unsupported" }` fallback. Live `WKWebView` guest rendering, native macOS permission prompts, and end-to-end `OrvletMac.app` qualification remain a separate native runtime gate.
