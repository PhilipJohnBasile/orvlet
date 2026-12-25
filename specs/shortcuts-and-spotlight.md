# Shortcuts, Siri and Spotlight

## Goal

A few safe Orvlet actions in the macOS Shortcuts app (and so in Siri, through a shortcut), and
recent task titles in Spotlight, opt-in. Reference: Osaurus exposes Shortcuts, Siri and Spotlight
through App Intents.

- **Ask Orvlet**: start a task in a chosen project with a prompt. It runs in Ask before changes (or
  Plan), and only after the user confirms it in Orvlet with the same sheet as the MCP bridge.
- **Open Task**: open a task.
- **Search Tasks**: find tasks by title.
- **Spotlight**: recent task titles, off by default because titles may be private.

Nothing here adds a network listener, telemetry or a background service. Nothing starts a task,
answers an approval, or chooses Edit automatically or Full access.

## Mechanism

Orvlet is an Electron app. App Intents must be compiled into a Swift target inside the app bundle
(the main executable or an App Intents extension), with metadata that Xcode's
`appintentsmetadataprocessor` extracts at build time, and the system registers them only for a
signed app. Electron's main executable is prebuilt, so the options are an App Intents extension
bundled in the `.app`, or links that Shortcuts opens with its built-in **Open URLs** action.

Orvlet ships both layers, with one behavior:

1. **Links (work in every build, including unsigned and development builds).**
   `orvlet://shortcuts/...` links, handled by the existing `orvlet://` protocol handler. A shortcut
   uses **Open URLs** with one of them. This is the supported mechanism today.
2. **App Intents extension (`packages/desktop/native/shortcuts`).** `AskOrvletIntent`,
   `RunOrvletAgentIntent`, `OpenOrvletTaskIntent`, `SearchOrvletTasksIntent` and an
   `AppShortcutsProvider` expose actions to Shortcuts and Siri. Ask and Run only open the links
   above; the owning window still presents the explicit task-start sheet and starts in Ask before
   changes. Open only opens the scoped link. Search reads tasks through the existing authenticated
   local channel (the MCP bridge socket, `specs/mcp-server-mode.md`) only when an authorized shared
   app-group container is supplied by the signing environment and "Use Orvlet from other apps" is
   on. Otherwise it opens the search in Orvlet. Packaging and signed-system acceptance are
   described in [`shortcuts-app-intents-extension.md`](shortcuts-app-intents-extension.md).

AppleScript was not used: an Electron app has no Cocoa scripting dictionary without a native
module, and scripting other apps needs an Automation (TCC) prompt.

## Links

| Link | Action |
| --- | --- |
| `orvlet://shortcuts/ask?project=<name or key>&prompt=<text>&mode=ask\|plan` | Ask Orvlet. `mode` defaults to `ask`; any other value is refused. |
| `orvlet://shortcuts/open-task?id=<task id>&workspace=<key>` | Open a saved task in the exact accessible workspace; task menus copy this scoped link (`specs/task-links.md`). Legacy ID-only links resolve a unique listed task. |
| `orvlet://shortcuts/search?q=<text>` | Open the command palette's task search (`#`, the conversations scope) with the text. |
| `orvlet://shortcuts/new-task?originUrl=<Git remote address>&prompt=<optional text>` | Select the open local project whose Git remote matches `originUrl` and start a new-task draft there, with the optional prompt typed into it. Nothing is sent. See "New task by Git remote". |

- Parsing and limits: `parseShortcutUrl` in `packages/shared/src/shortcuts-spotlight.ts` (prompt
  1–20,000 characters, as for the MCP bridge; search text up to 500; task ids `[A-Za-z0-9._:-]`, at
  most 256). An invalid link does nothing but show "Orvlet did not run the shortcut" with the reason.
- `project` is matched against the projects open in Orvlet windows: first by workspace key
  (`workspaceIdentity?.trim() || workspacePath`, exactly), then by name when exactly one open project
  has it (case-insensitive). A path never matches a remote identity. Two projects with the same name
  are refused ("use the project's folder path instead"). The **No project** pseudo-project is not a
  target. Orvlet never opens a folder for a shortcut.
- Links that arrive before Main is ready (a cold start from Shortcuts) wait (at most 5) and run once
  the handler is installed; "Ask Orvlet" then waits up to 20 seconds for a window to be ready.
- Development builds do not register the `orvlet://` handler with the system
  (`desktopProtocolClientRegistration.ts`); packaged builds do.

## New task by Git remote

Row 1854 (extends row 982, Deep links). `orvlet://shortcuts/new-task?originUrl=…[&prompt=…]` lets a web
page, a README or another tool open a new task in the right project without knowing where the repository
sits on this Mac.

- **The link.** `originUrl` is the address of one of the project's Git remotes: `https://host/owner/repo`,
  `ssh://git@host/owner/repo.git` or `git@host:owner/repo.git` (`parseShortcutUrl`; a value that is not a
  network Git address, such as a file path, is refused with a reason). `prompt` is optional, at most
  20,000 characters. Other parameters, repeated parameters, credentials in the link and a port are refused.
- **The key.** Addresses are compared as `host/owner/repo` keys (`normalizeGitRemoteOrigin`,
  `@orvlet/shared/git-remote-origin`): lowercase, no scheme, user name, password, token, port or `.git`,
  so every spelling of one remote matches and a credential in the link never reaches a window or a log.
  Only the key travels between processes.
- **Match.** Main asks every ready window `shortcuts.matchOrigin { origin }` (a window-only relay
  method; it is not in the external MCP bridge list, so no external client can call it). A window reads
  each of its **open local** projects' remotes through `IGitService.getRemoteOrigins` (the Host's
  `git config --get-regexp ^remote\..+\.url$`, hardened at `read`, five seconds; the raw addresses stay on
  the Host and only keys come back) and answers with the workspace keys that have the key. Remote
  projects and the No project entry never match, and a path never matches a remote identity. Exactly
  one project must match: none ("No open project has a Git remote for <key>. Open the project in Orvlet
  first; links never open folders.") or several ("More than one open project…") is refused with that
  message. The same project reported by two windows counts once.
- **Prefill.** Main asks that window `shortcuts.newTask { workspace, prompt? }`. The window selects the
  project and starts a new-task draft in it, with the prompt typed into the draft
  (`requestOpenProjectNewTask`, handled by Root with `startNewTaskFromActiveWorkspace`, no
  `submitInitialPrompt`). **The prompt is never sent automatically**: no task is created or started, no
  model is called and no approval is asked; the user reads the draft and sends it. Main then brings that
  window forward. The link needs no start sheet because nothing starts.
- A link that arrives before Main is ready waits like the other shortcut links; shortcuts never open a
  folder, connect a remote or change a setting.

Verification: `tests/shortcuts-new-task-origin.row1854.test.ts` (keys, link parsing, window-only methods,
Main's flow with fake windows), `packages/services/test/gitRemoteOrigins.row1854.test.ts` (real
repositories), `packages/ui/test/newTaskByOrigin.row1854.test.tsx` (matching over real repositories and
the prefill answer), and `tests/fixtures/deep-link-new-task-real-app.row1854.mjs` (the real window: two
open Git projects, the link delivered by a second process through the single-instance `second-instance`
path into `handleDeepLink`, an absent remote refused by key, and the matching remote's project shown
with the prompt as its unsent draft; receipt `docs/parity-workstreams/receipts/row1854-20261103-r3/`).
Not run there: the macOS LaunchServices `open-url` Apple Event and packaged-app protocol registration,
which development builds do not register (see "Links").

## Ask Orvlet: confirmation and start

Event order (Main owns no task state; windows answer from what they hold):

```text
link → parseShortcutUrl → ShortcutActionController (one pending ask at a time)
     → relay "workspaces.list" (origin: shortcut) to ready windows → match the project
     → "start a task?" sheet on that window (MCP bridge sheet, requester "A shortcut or link")
     → Start Task: relay "tasks.start" (origin: shortcut) → the window's createSession
       (firstInput mode "build", planEnabled for plan) → open the new task
     → Don't Start / 120 s without an answer: nothing is created
```

- The sheet is the MCP bridge's (`describeMcpBridgeStartSheet`): "A shortcut or link wants to start
  a task in <project>", the mode, the prompt (shortened after 600 characters with the total length
  stated), **Start Task** and **Don't Start** (default and cancel).
- While one ask waits for the user, another is refused without a sheet (a shortcut in a loop cannot
  stack confirmations).
- Windows answer a request whose `origin` is `shortcut` even while "Use Orvlet from other apps" is
  off, but only `workspaces.list`, `tasks.list`, scoped `tasks.open` and `tasks.start`; everything else still requires the bridge
  switch. `tasks.start` reaches a window only after Start Task. Implementation:
  `packages/desktop/src/main/shortcuts/`, `McpBridgeRelay` (origin), `McpBridgeHost`
  (`isShortcutWindowRequest`). The scoped internal task-open schema is distinct from the
  external MCP method, whose ID-only schema rejects a workspace field.
- The task then runs like any task the user started: the project's default model, its rules, Ask
  before changes (or Plan), approvals in Orvlet.

## Spotlight

- **Switch:** Settings → General → **Shortcuts and Spotlight** → **Show recent tasks in Spotlight**,
  off by default, stored in `{home}/.orvlet/v2/spotlight.json` (`{ "version": 1, "enabled" }`; a
  missing or invalid file reads as off). It cannot be turned on when the helper is missing.
- **What is indexed:** while on, each main window reports the recent tasks it already shows (the
  Agents page model: active and recently active tasks) per project, at most 50 per project and 200
  in total, debounced by two seconds and sent only when changed. Each item has the task title, the
  project name, the last activity time, the domain `app.orvlet.tasks`, the identifier
  `orvlet-task:<task id>` and an expiration of 30 days (so a stale title cannot linger). No task
  content, prompt, path or model is indexed.
- **Removal:** a project's report is its complete list, so a deleted (or no longer recent) task is
  removed unless another open window still shows it; a project with no tasks is reported only after
  it had some in that window, so a project that is still loading never clears its items. Turning the
  switch off removes every Orvlet item (the whole domain) and forgets the ledger; reports are ignored
  while off. If items remain from a run that was turned off (for example the helper failed), the next
  start removes them.
- **Ledger:** `{home}/.orvlet/v2/spotlight-index.json` holds item ids, their project keys and a hash
  of the indexed text, never titles. A failed helper call leaves the ledger unchanged, so the next
  report retries. **Delete All Data…** first removes every Orvlet item from Spotlight (when the
  helper is present), then deletes both files with the rest of the data folder.
- **Opening a result** continues `com.apple.corespotlight.searchableitem` in the app (listed in
  `NSUserActivityTypes`). Main parses `kCSSearchableItemActivityIdentifier` with
  `parseSpotlightContinuationTarget` (next to Handoff in `desktopHandoff.ts`):
  `orvlet-task:<taskId>` keeps the existing task route (`openTaskInMainWindow`), while
  `orvlet-collection:<id>`, `orvlet-meeting-note:<id>` and `orvlet-artifact:<id>` forward the
  validated target to a ready main window over `orvlet:spotlight-open-content` without logging
  titles, paths or private content (see "Complete Spotlight continuation").
- **Helper:** `packages/desktop/native/spotlight` (`orvlet-spotlight`, built by
  `scripts/build-spotlight-helper.mjs`, bundled at `Contents/Resources/spotlight/`). One JSON request
  per run on stdin (`index`, `delete`, `deleteAll`), one answer line; it accepts only
  `orvlet-task:` ids and deletes only its own domain; a run that does not answer in 15 seconds is
  killed, so no helper outlives its call. It embeds an `Info.plist` with the app's bundle identifier
  so Core Spotlight files the items under Orvlet. `--dry-run` uses an in-memory index; Main passes it
  when `ORVLET_SPOTLIGHT_DRY_RUN=1` (tests and observation runs).
- **Claimants:** `corespotlightd` accepts a Developer ID helper's writes for the app's bundle
  identifier only when it can rule out a higher-provenance claimant of that identifier. With one
  registered copy of the app (a normal install) the helper's index, query and domain removal work
  (row 338 receipt, with a distinct probe identifier). When LaunchServices has many registered copies
  with the same identifier (for example dozens of local build outputs), it rejects the write
  ("cannot rule out a higher-provenance claimant"); the helper then answers an error, the ledger is
  unchanged and the next report retries. Nothing is indexed and nothing private leaks in that case.

## App Intents

`packages/desktop/native/shortcuts` (SwiftPM and Xcode extension target, macOS 14):

- `OrvletShortcutsCore`: the links (`ShortcutLinks`, the same form encoding as the app's
  `buildShortcutUrl`), `IntentActions` (Ask and Open only open links; Search returns bridge results
  or opens the search), the bridge client (hello with the token, one request per connection, never
  retried; the token only in `hello`), the bridge file checks (a regular file of this user, not
  readable or writable by others, as the `orvlet mcp serve` CLI checks), and `TaskSearch`.
- `OrvletAppIntents`: the intents and `OrvletTaskEntity` with a string query over the bridge.
- The extension target (`Extension/OrvletAppIntentsExtension.swift`): the `AppIntentsExtension`
  entry point and `OrvletShortcuts` (Siri phrases for Ask, Run agent, Search Tasks and Open Task).

### Packaging and what still needs a person

The packaging step (`embedAndSignShortcutsExtension` in electron-builder's `afterSign`, see
[`shortcuts-app-intents-extension.md`](shortcuts-app-intents-extension.md)) builds the extension,
places it in `Orvlet.app/Contents/Extensions/OrvletAppIntents.appex` and signs it with the identity
already on the app. The `OrvletShortcuts` App Shortcuts provider lives in the extension target so the
Siri phrases are extracted. No App Group is configured, so Search Tasks opens Orvlet's search.

Still needed at the installed signed app with a person present: the actions appear in the Shortcuts
app and run (Ask and Run show the task-start confirmation in Orvlet), Siri runs Ask and Run by voice,
and a Spotlight result for a task opens that task.

## Verification

- `tests/shortcuts-spotlight.test.ts`: link parsing and building (and the Swift form), Spotlight
  continuation, the ask flow with fake windows and sheet (confirmed → `tasks.start` in Ask and the
  task opens; declined → nothing; a second ask while one waits is refused; project matching by key
  or unique name, a path never matching a remote identity, No project refused; cold start waits for a
  window), the relay's origin, and the Spotlight controller with a fake index (off by default, add,
  re-index on title change, remove deleted tasks, keep a task another window shows, turning off
  removes everything, cleanup at the next start, retry after a failure, the 200 cap, ledger without
  titles), plus the real helper compiled and run with `--dry-run`.
- `packages/desktop/native/spotlight/protocol-tests.swift`: the helper protocol against the
  in-memory index (foreign ids refused, domain removal, caps).
- `swift test` in `packages/desktop/native/shortcuts`: links, the ask intent never opening an
  invalid request, the bridge client against a scripted connection, file checks, search fallback,
  no token in errors.
- `packages/ui/test/macIntegration.test.ts`: which shortcut requests a window answers while the
  bridge is off, and the Spotlight report.
- `tests/shortcuts-app-intents-packaging.test.mjs`: the xcodebuild arguments, the metadata check
  (every action and an App Shortcut for each), the afterSign decision and the host signing identity.
- Not verified by tests: the real Core Spotlight index (never written by tests), a Spotlight result
  opening the task, and App Intents running from Shortcuts or Siri (they need the installed signed
  app and a person).

## Native integration settings

Shortcuts and Spotlight lists the native actions and shows the local bridge's reported
availability. Search falls back to opening Orvlet when the extension cannot use the bridge.
The Desktop Widgets subsection describes the snapshot and app-lock integration. Reporting native
integration status in Settings does not establish that macOS registered either extension.

## Additional local projections and actions

The native helper accepts a scoped request for knowledge collections, meeting notes, or artifacts
only with `optIn: true`. Each scope has a fixed identifier prefix and distinct Core Spotlight
domain. Inputs are bounded item metadata and optional inline thumbnail bytes. Unknown scopes,
mixed prefixes, and thumbnail path or URL substitution are refused. A scoped removal can run
without an opt-in so turning a feature off can clear its entries. An unscoped legacy request
continues to refer to the task domain. Main owns opt-in and publication. Task opt-in alone does
not authorize publishing any of the new categories.

`orvlet://shortcuts/quick-entry` opens the existing Quick Entry panel through its normal lock and
availability checks. It takes no arguments, submits nothing, and does not activate the microphone.

Settings also offers **Show local knowledge and artifacts in Spotlight** while recent task indexing
is enabled. This additional choice starts off. The existing Main controller owns the choice,
per-category ledger, report order and deletion. Windows already receive collection metadata and
task lists via the Local Host. They publish global knowledge collection names and artifact titles
from at most the 12 most recent local tasks shown on the Agents page. For those tasks' local projects,
the file service lists the immediate `meeting-notes/` directory and contributes regular Markdown
filenames. Window reports are complete only for a source listing that answered successfully. Each category has the task index's 200-item limit and
30-day expiry. The projection includes titles and timestamps and omits paths, transcripts,
artifact bodies and thumbnails. Turning this setting off clears the three additional categories.
Turning off task indexing or clearing all data clears all categories. Main also filters out any
remote workspace identity from content reports before planning or indexing, keeping the three
additional categories strictly local. Task result continuation keeps its existing route.

## Complete Spotlight continuation

All four indexed Core Spotlight identifier prefixes continue into Orvlet through a single strict
parser (`parseSpotlightContinuationTarget` in `packages/shared/src/shortcuts-spotlight.ts`):

| Prefix | Kind | Indexed identifier shape | Resolution and destination |
| --- | --- | --- | --- |
| `orvlet-task:` | `task` | `<taskId>` | Existing Main Handoff/task route (`openTaskInMainWindow`). |
| `orvlet-collection:` | `knowledgeCollection` | `<collectionId>` | Verified against the Local Host's global collections (`knowledgeService.listCollections({ workspace: null })`), then opens **Settings → Knowledge** and focuses that collection card. |
| `orvlet-meeting-note:` | `meetingNote` | `<sha256(JSON.stringify([workspaceKey, fileName]))>` | Verified across open local project workspaces' immediate non-symlink `meeting-notes/` directories (`fileService.resolvePath` + `readdir`, refusing symlinks and escapes), activates that local workspace if needed and opens the Markdown note in the side pane. |
| `orvlet-artifact:` | `artifact` | `<taskId>:<artifactId>` | Split on the last `:` (preserving colons in `<taskId>`), verified uniquely against open local workspaces and `artifactService.listArtifacts({ taskId })`, selects the task and opens the artifact via `ArtifactViewRequestHost`. |

- **Strict validation:** Continuation parsing accepts only `com.apple.corespotlight.searchableitem`
  with an own string `kCSSearchableItemActivityIdentifier` carrying one of the four prefixes and a
  non-empty ASCII opaque identifier (`[A-Za-z0-9._:-]`, at most 256 characters, rejecting `.`, `..`
  and any `..` traversal sequence, control characters, slashes, whitespace or oversized IDs).
  `parseSpotlightContinuation` and `parseContinuedTaskActivity` stay backwards-compatible for task
  targets (`parseContinuedSpotlightActivity` covers both `app.orvlet.task` Handoff and all four
  Spotlight target kinds).
- **Local ownership and privacy:** Main owns activity intake and window forwarding, logs only the
  fixed target kind without titles, paths or item identifiers, and owns no task or content state.
  The renderer resolves non-task targets exclusively through the window's Local Host services
  (`useBaseWorkspaceServices`). Remote workspaces are never scanned or opened for local Spotlight
  content, and a filesystem path never matches a remote workspace identity.
- **Honest failure semantics:** A stale/deleted item, a closed local workspace, an unavailable
  service, a remote-only task match, or an ambiguous match across multiple local owners never opens
  a substitute item or fails silently; the window shows a plain toast explaining that the Spotlight
  item is unavailable (or ambiguous, or belongs to a remote workspace). Newer continuation requests
  supersede older in-flight async resolutions so stale results cannot navigate late.
- **Verification:** `tests/shortcuts-spotlight.test.ts` (all four continuation prefixes, round-trip
  from index controller to continuation parser, malformed/oversized/traversal/unknown-prefix
  rejection, Handoff + Spotlight routing in `desktopHandoff.ts`, opt-in toggles, per-domain
  deletion, remote content exclusion) and `packages/ui/test/spotlightContinuation.test.ts`
  (reporter-to-resolver ID round-trips for collections, meeting notes and artifacts, deleted items,
  ambiguous local matches, symlink escapes, and remote workspace refusal). Real macOS Core
  Spotlight continuation in a signed `.app` still requires manual verification with a person
  present.
