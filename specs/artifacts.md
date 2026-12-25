# Artifacts

An artifact is a file the agent wrote (HTML, SVG, Markdown, Mermaid or an image) that the user opens
in a side-pane tab to look at, keep versions of, export or share. Artifacts are local: nothing is
uploaded, published or fetched from a hosted service. MCP Apps (`specs/mcp-apps.md`) reuse the same
sandbox.

## Opening

- A Write or Edit tool result whose file is `.html`/`.htm`, `.svg`, `.md`/`.markdown`,
  `.mmd`/`.mermaid` or an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.bmp`) shows
  **Open as artifact** next to the file chip. Nothing opens automatically.
- The tab (`type: "artifact"`, `packages/ui/src/lib/workspaceSidePane.ts`) belongs to the task
  (`ownerTaskId`) and carries the workspace scope (`workspacePath`, `workspaceIdentity`,
  `remoteSessionId`). Its identity is `artifact:<workspaceKey>:<taskId>:<path>` with
  `workspaceKey = workspaceIdentity?.trim() || workspacePath`; opening the same file again focuses
  the existing tab.

## Rendered and source views of an HTML artifact (row 1789)

A generated `.html` or `.htm` file opened as an artifact (the **Open as artifact** chip of its Write
or Edit result, or the artifact gallery) shows the interactive page in the artifact sandbox
(`kind: "html"`, `<webview>` on the `orvlet-artifact:` mount). The artifact toolbar has a
**Rendered / Source** toggle (`ArtifactSourceToggle`, `data-testid` `artifact-view-rendered` and
`artifact-view-source`): Source shows the version's entry HTML read-only in the code viewer
(`ArtifactHtmlSource`), highlighted as HTML, and nothing in it runs; Rendered returns to the page. The
toggle follows the shown version (historical versions included) and never changes the file.

## Views and links (row 1867)

- **Views.** `extractArtifactViews` (`packages/shared/src/artifactViews.ts`) lists the views of an
  HTML artifact in document order: elements with `data-orvlet-view`, `role="tabpanel"` panels and
  `<section>`/`<article>` elements that have a valid id (`[A-Za-z][A-Za-z0-9._:-]{0,63}`); a page that
  marks none uses the targets of its own `<a href="#id">` links. The label is `data-orvlet-view`,
  `aria-label`, `data-title`, `title`, the first heading, or the humanized id. At most 50 views.
- **Views menu.** An artifact with views shows **Views (n)** in the toolbar. Choosing a view loads the
  mounted address with `#anchor` (`withArtifactViewAnchor`; the anchor is validated, so a forged value
  cannot add anything else to the address). Each view has **Copy link**.
- **Link.** `orvlet://shortcuts/open-artifact?task=<id>&workspace=<key>&artifact=<id>#<anchor>`
  (`buildArtifactViewLink`; `workspace` is `workspaceIdentity?.trim() || workspacePath`). Any other
  parameter, a repeated parameter, credentials or an invalid anchor is refused by `parseShortcutUrl`.
- **Opening.** Main's `ShortcutActionController` runs the same exact-workspace task open as
  `open-task` and adds `{ artifact: { artifactId, anchor? } }` to the window's `tasks.open` request
  (the internal window schema only; the external MCP `tasks.open` stays id-only). After the window
  verified and opened the task, `ArtifactViewRequestHost` waits (20 s) until that task and workspace key
  are the open ones, lists the task's artifacts, and opens the artifact tab on the anchor (an
  existing tab for the file is updated). An artifact that is no longer in the task shows a notice.

## Keeping an inline visual

An inline chart or diagram's **Save as artifact** (`specs/inline-visualization.md`, "Keep a visual")
creates `<project>/artifacts/<title>.html` through `IArtifactService.createVisualArtifact` (Host side
`visualArtifactFile.ts`, row 1850) and captures it, then opens it in the artifact pane.

## Ownership

| State | Owner | Where |
| --- | --- | --- |
| Source file | the workspace | read through the workspace's own host |
| Versions, stars, thumbnails, CDN approvals | `IArtifactService` on the host that owns the workspace | `<orvlet data root>/artifacts/v1/<taskKey>/` |
| Mounted copies served to the sandbox | Main (`packages/desktop/src/main/artifacts`) | `<userData>/artifact-mounts/`, cleared at startup; memory only for a version encrypted at rest |
| Open tab, selected version, live reload timer | the artifact pane in the renderer | memory |

- The renderer never reads a workspace path directly. It calls `IArtifactService` through
  `useWorkspaceServices(path, remoteSessionId, workspaceIdentity)`, so a remote workspace's
  versions are captured and stored by that remote host (the window Host's remote connection
  collection registers that host's `IArtifactService`). Remote paths are never mounted: Main only
  serves the bytes the renderer hands it for one version.
- Main owns only the protocol, the session partition, the mounts, printing and thumbnails. It holds
  no task state.

## Version store (`packages/services/src/artifacts`)

- `captureVersion({ taskId, path })` reads the entry file and, for HTML and Markdown, the relative
  files it references (`src`, `href`, `poster`, Markdown image links). Every referenced file must
  resolve by `realpath` inside the entry file's directory; `..`, absolute paths, URLs with a scheme,
  and symlinks leaving the directory are skipped. Limits: entry ≤ 5 MiB, ≤ 32 assets, ≤ 20 MiB per
  version. A file over a limit fails the capture with a plain error.
- Each file is stored once under `objects/<sha256>` (content-addressed). A version is a manifest
  (`entry`, sorted `files[{ path, sha256, size, mediaType }]`) and its hash is the SHA-256 of the
  canonical manifest JSON. Capturing an unchanged file returns the existing version
  (`created: false`); the store never holds two versions with the same hash in a row.
- `taskKey` is the task id when it matches `[A-Za-z0-9_-]{1,128}`, otherwise a SHA-256 prefix of
  it. `artifactId` is a SHA-256 prefix of `taskId + "\0" + realpath(entry)`.
- The index (`index.json`, version 1, runtime-validated; an unreadable index is set aside as
  `index.json.corrupt-<time>` and never silently overwritten) lists each artifact's path, kind,
  title, `starred`, versions (`hash`, `createdAt`, `source: "capture" | "restore"`), the approved
  CDN URLs and whether a thumbnail exists. Writes are atomic (temp file + rename), mode 0600.
- Writes from separate window Hosts that share this data folder take the index file lock and read
  the latest index before changing it, so concurrent metadata updates are not lost.
- `restoreVersion` writes every file of that version back to its path under the artifact's
  directory (the same containment rule) and records a new `restore` entry pointing at that hash, so
  history is never rewritten. It is a user action from the pane; it is not an agent tool.
- `setStarred`, `setThumbnail` (PNG ≤ 512 KiB) and `setApprovedCdnUrls` update metadata only.
- Versions of one artifact are capped at 200; older unstarred entries leave the index, objects stay.
- **Encryption at rest (opt-in).** With **Encrypt artifacts and review comments** selecting artifact
  versions (`specs/encrypted-storage.md`, "Artifact and review encryption"), every file under the
  task's folder (objects, manifests, index, thumbnails, live data, set-aside copies) is a sealed file
  bound to its path, written through the scoped cipher the encrypted-storage service hands this store,
  under the index lock that already serializes writes. Reads open plaintext and sealed files; without
  the key a read or write fails with the locked error and the index is never set aside.
  `readVersion` returns `encryptedAtRest` so the pane mounts that version in memory only.

## Serving: `orvlet-artifact://`

Main serves an admitted mounted version through a bounded response body (row 2842,
`specs/resident-memory.md`). HEAD checks resolution without loading bytes; GET streams a disk
mount in 64 KiB chunks or reads immutable views of an encrypted memory mount. Response construction
does not duplicate a complete file. Cancellation, EOF and body errors close any open file. Mount
admission, containment, CSP, encryption and partition permissions stay on their existing path.

- The scheme is registered privileged (`standard`, `secure`, `supportFetchAPI: false`,
  `corsEnabled: false`, `stream: true`) together with `orvlet-media` before `app.ready`.
- URL: `orvlet-artifact://<host>/<versionHash>/<relative path>`. `<host>` is the task key for
  artifacts (lowercased, `[a-z0-9-]`, otherwise `t-` + a hash) and `mcp-<hash>` for MCP Apps, so
  each task and each MCP server/resource pair is its own origin.
- The handler is installed only on the dedicated partition `persist:orvlet-artifacts`
  (`session.fromPartition`); the default session and the embedded browser partition do not serve it.
- Containment: the handler rejects credentials, ports, query strings used as paths, encoded
  separators, `..` segments and absolute paths, joins the path under the mount root for
  `<host>/<versionHash>`, and serves the file only if its `realpath` is inside that root and is a
  regular file. Anything else is `404` with no detail.
- Every response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
  `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer` and this policy:
  `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:;
  connect-src 'self' (the artifact's own files; every other origin is cancelled anyway);
  frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none';
  base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. Derived documents (Markdown and
  Mermaid print views) use `script-src 'none'`.
- The partition cancels every request whose URL is not `orvlet-artifact:` (plus `devtools:` and
  `chrome-extension:` are not special: they are cancelled too). All permission requests and checks
  are denied, device permissions are denied, downloads are cancelled, `window.open` is denied and
  navigation away from the artifact's own origin is cancelled.
- **No WebRTC path out.** `webRequest` does not see WebRTC (STUN/TURN/peer traffic), so the
  partition's proxy is a blackhole (`http://0.0.0.0:0`, with `<-loopback>` removing Chromium's
  implicit loopback bypass) and every webContents in the partition (artifact and MCP App guests,
  their frames, and the hidden print/thumbnail windows) uses the WebRTC IP handling policy
  `disable_non_proxied_udp`. No UDP leaves the partition and TCP relays go to the blackhole. The
  only proxy bypass entries are the exact `https://host:port` origins of approved CDN files; Main
  applies them before a mount returns its URL. `RTCPeerConnection` still exists but gathers no
  candidates.
- **CDN allowlist (off by default).** When the entry HTML has `<script src="https://…"
  integrity="sha…">` or `<link rel="stylesheet" href="https://…" integrity="sha…">`, the pane
  lists those exact URLs with their host and offers **Allow these CDN files for this artifact**.
  Approval is stored per artifact on the owning host. Only the exact approved URLs are let through
  the partition (script, stylesheet and font requests), and the policy adds exactly those URLs to
  `script-src`/`style-src`. A URL without `integrity` is never offered. Revoking removes them.
- Rendering: HTML, SVG and images load in a `<webview partition="persist:orvlet-artifacts">`.
  `will-attach-webview` in Main accepts that partition only with an `orvlet-artifact:` URL, removes
  any renderer-supplied preload (ordinary artifacts have no preload and no bridge; a live artifact,
  one that declares capabilities, gets only Main's live bridge preload on its own `live-` origin,
  `specs/live-artifacts.md`), forces `contextIsolation`, `sandbox`,
  `webSecurity`, no Node, no nested webviews, and no popups. Markdown and Mermaid are shown with the
  existing sanitizing renderers (click-to-load remote images, Mermaid `strict`), never with scripts.

## Pane features

- **Live reload.** While the tab is open the pane polls the file's `stat` (size, mtime) every
  1.5 s through the workspace's file service. A change captures a version; a new hash remounts and
  reloads the view. A failed read keeps the last good version and shows the error. The file's
  `stat` is recorded before the first capture, so a change made between opening and the first
  poll (for example applying a design system, `specs/design-systems.md`) is still captured.
- **Versions.** The version menu lists versions newest first with time and source. Selecting one
  shows it read-only (live reload pauses until **Back to latest**). **Compare with current** shows
  a unified diff of the entry text using the side pane's `DiffViewer`. **Restore this version**
  asks for confirmation, then calls `restoreVersion`.
- **Star.** Stars an artifact; starred artifacts sort first in the task's artifact list.
- **Thumbnail.** After a version first renders, Main captures the view (`capturePage`, 480 px
  wide PNG) and the pane stores it with `setThumbnail`.
- **Print / Export PDF.** Main loads the mounted version in a hidden window in the same partition
  (no preload, same policy), calls `webContents.printToPDF`, and asks where to save through the
  native save dialog. Markdown and Mermaid print from a derived static document built from the
  sanitized rendering. Nothing is written without the save dialog.
- **Open in browser.** Opens the mounted copy's `file://` entry in the default browser after a
  confirmation that says the copy runs there without Orvlet's sandbox. A version encrypted at rest
  has no disk copy, so the action is unavailable and the pane shows "Encrypted at rest".
- **Reveal in Finder.** Local workspaces only; hidden for remote workspaces.
- **Console.** The pane listens to the artifact webview's `console-message` event (the guest's
  `console.log/info/warn/error`, uncaught errors and CSP violation reports) in the renderer; nothing
  is injected into the guest and no bridge is added. Messages are kept in memory for the open tab
  (at most 500, each at most 2,000 characters, oldest dropped first), with level, text, source file
  (the path under the version, never a host path) and line. A **Console** toggle in the pane shows
  them in a drawer below the view with a count badge for warnings and errors, **Clear**, and
  **Copy**. Messages go into a buffer outside React and the view updates at most every 250 ms;
  while the drawer is closed only the counts update, so a chatty page does not re-render the pane or
  transcript per message. A reload or new version appends a "Reloaded (version <short hash>)" separator instead of
  clearing, so errors from the previous run stay readable. The text is shown as plain text. Live
  artifacts (`specs/live-artifacts.md`) keep their own view and have no console drawer yet.
- **Math in Markdown artifacts.** Markdown artifacts render with the same renderer as chat
  messages, including KaTeX math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) from the bundled `katex`
  package; no font or script is fetched. The derived print view prints the math through KaTeX's
  MathML (its HTML layer is hidden there, since the mount has no KaTeX fonts).
- **Alert callouts in rendered Markdown (row 2245).** A block quote whose first line is a GitHub
  alert marker — `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]`,
  case-insensitive — renders as a typed callout (a colored rule, an icon and the type's name)
  with the rest of the quote as its body, in chat replies and rendered files alike. Unknown
  markers and markers that are not at the very start of the quote stay a plain quote with the
  marker text visible.
- **Frontmatter hidden in the rendered file view (row 2248).** When a Markdown file opens with a
  YAML frontmatter block (a leading `---` line closed by a `---` or `...` line), the rendered
  preview and its heading outline skip the block instead of rendering it as markup soup; the
  source view and the file are unaffected, and selection-to-source mapping keeps working on the
  raw text. Without a closing line nothing is hidden. Chat replies are not stripped — a leading
  `---` there is content, not file metadata.
- **Side by side.** An artifact tab can show a second artifact of the same task next to it:
  **Show side by side** lists the task's other artifacts (starred first) and splits the tab into
  two views with a draggable divider (20–80 %, remembered for the tab while it is open). Each view
  has its own version selection and live reload; **Close** on the second view returns to one
  view. Both views use the same sandbox and mounts as a single artifact. This works together with
  the stacked side-pane regions (`specs/side-pane-layout.md`), so up to four artifacts can be seen
  at once.
- The side-by-side chooser can display a saved thumbnail for the selected artifact. The view
  reads only that thumbnail from the current task's owning Host. A missing or unreadable thumbnail
  leaves the artifact selectable and shows a text state. The chooser does not mount or run another
  artifact before the user opens it, and changing the selection drops the prior thumbnail result.

## Review comments and the review policy

Comments on an artifact (a text selection in Markdown/Mermaid, or the whole artifact) and the
per-project "review artifacts before the agent continues" policy are specified in
`specs/review-feedback.md`.

## IPC (`packages/shared/src/artifacts.ts`)

`orvlet:artifact-mount`, `orvlet:artifact-mount-mcp-app`, `orvlet:artifact-print-pdf`,
`orvlet:artifact-capture-thumbnail`, `orvlet:artifact-open-external`. Every request is validated at
runtime in Main (sizes, hashes, host names); a mount's version hash must equal the hash Main computes
from the files it receives. Main accepts these calls only from the Orvlet interface's own frames.

## Failure semantics

- A file that disappears keeps the last captured version visible with "The file is no longer
  available".
- A capture over a limit shows the limit; nothing is stored.
- An unreachable remote host shows the host error; stored versions of other hosts are untouched.

## Verification

- `tests/artifact-sandbox.test.ts`: URL parsing and containment (`..`, encoded
  separators, absolute paths, symlink escape), CSP and response headers, the partition request
  filter (only the scheme and approved CDN URLs pass), permission denial, and the blackhole proxy
  configuration (only approved CDN origins bypass it) with the WebRTC IP handling policy.
- `packages/services/test/artifactStore.test.ts`: capture, dedupe, asset containment, restore,
  star, limits and index recovery, plus concurrent metadata writes from two stores sharing one data
  folder.
- `tests/artifact-encryption.test.ts` and `tests/artifact-mount-memory.test.ts`:
  encryption at rest of the version store and memory-only mounts (`specs/encrypted-storage.md`).
- `packages/ui/test/mcpAppBridge.test.ts` (last case): artifact tab identity and reuse.
- `packages/ui/test/artifactConsole.test.ts`: console buffer limits, levels, separators on reload,
  source paths without host paths; side-by-side divider bounds and candidate list.
- `packages/ui/test/artifactConsoleView.test.tsx`: `console-message` events of the guest element
  appear in the drawer with the problem count and a separator after a new version.
- `packages/ui/test/markdownMath.test.tsx`: inline and display math in a Markdown artifact render
  KaTeX markup, the print document keeps it as MathML, and invalid TeX renders as text.
- Real app (isolated profile): open generated HTML and SVG artifacts, edit to create versions,
  compare, restore, export PDF, and confirm `fetch("https://example.com")` from an artifact fails.
  An `RTCPeerConnection` with a STUN server and a TCP TURN server pointing at local listeners must
  deliver no packet or connection to either listener.

## Width presets (row 2093)

An HTML artifact's preview has a width switch: **Desktop 1280**, **Tablet 768**, **Phone 390** and **Fill**
(the default, remembered per viewer under `orvlet-artifact-html-width`). The sandboxed page keeps its own
webview partition and permissions; only its frame is sized: a design width wider than the pane renders at
that width and is scaled down (`transform: scale`, never above 1) to the pane's width, and the frame is as
tall as the pane looks after scaling, so the page scrolls vertically on its own. A narrower design width
renders unscaled and centered. SVG, image and live artifacts are not wrapped. Geometry:
`packages/ui/src/artifacts/htmlWidthPresets.ts`; frame: `HtmlWidthFrame.tsx`. Test:
`packages/ui/test/htmlWidthPresets.test.ts` (geometry, presets, stored value).


## Binary artifact version response (row2842, 2026-11-17)

The existing Host-owned `readVersion` operation accepts optional `encoding: "binary-v1"`.
Without it the existing object/base64 response remains unchanged. With it the response is
`[metadata, [[relativePath, mediaType, Uint8Array], ...]]`; both levels containing payloads
are arrays so the existing RPC binary serializer handles each byte buffer directly instead
of embedding base64 in an object JSON response. This changes neither RPC framing nor the
Host version/object store. Unknown explicit encodings refuse. An older Host can ignore the
optional request field and return the legacy object in the same response; no hidden retry
or second read is needed.

The pane normalizes either response to one transient byte projection. It preserves all
load-scope/stale-result guards and workspace identity/remote-session routing. Main receives
the same validated mount bytes and owns only its mounted copy. Encrypted-at-rest flags must
survive both formats; no plaintext disk spool or alternate credential/path authority is
introduced. Publishing/export APIs retain their existing legacy data format. Image viewer
base64 may be derived locally when required by its existing data-URL contract; it is not
sent through the Host RPC response in binary mode.

Verification requires Host binary/legacy equivalence, real RPC framing without payload
base64, corrupted object and unknown-version refusal, retained encrypted flags, UI legacy
normalization, byte identity without an additional binary normalization copy, and malformed
reply refusal. This removes a known JSON/base64 payload boundary. It does not claim the
remaining RPC assembly, MessagePort clone or Main mount copies are zero-copy, and cannot by
itself promote original row2842.


## Immutable object file handoff (row2842)

The local Host owns artifact task/version authorization and content-addressed object bytes.
`storeVersion` creates missing objects with `writeBytesAtomically`; conversion also replaces
objects through that function. Neither owner edits a published object inode in place. This
immutable-inode contract applies to every future object writer. Unlink and atomic replacement
are allowed. Main may pin a validated plaintext object inode with an exclusive native hard link
inside its private version-cache transaction. This is a lifetime pin, not a CoW snapshot: an
out-of-band program writing the inode in place violates the contract and can alter linked bytes.
It is not a security boundary against another program running as the same local user.

Main accepts only runtime-validated metadata from the current authenticated local Host, never
renderer-supplied paths. It derives each object path from that Host's data root, task key and
content hash, refuses linked/escaped directory layouts, checks the exact manifest hash and size,
and hashes linked file contents with bounded stream buffers. No payload buffer is sent through
renderer/Main IPC for this route. Publication stays inside the existing encryption owner's exact
conversion file lock, after reading its non-secret policy marker. An encrypted, unreadable or
malformed marker refuses disk admission, including a marker without an available key ID. Main
never chmods a linked file because that would change the Host's inode. Private parent directories
protect the cache; the existing object writer creates files with mode0600.

A native link on another filesystem or an unsupported filesystem returns explicit buffer-required;
it never silently copies. Main removes only its private transaction on failure. Atomic Host
replacement, encryption conversion and source unlink leave an accepted inode pinned until Main
removes its cache entry. The existing memory-only mount path retains responsibility for purging
accepted plaintext caches when encryption is observed.

The native-link helper alone grants no renderer capability and authorizes no task/version. It
must be wired through bounded one-use, expiring, window/current-Host-bound metadata tickets
before production use. Older/remote/encrypted Hosts retain binary-v1 memory-safe transport. The
pane must retain its stale-load guard before ticket consumption; admission/publication must
recheck the originating Host lease. Full acceptance requires that wiring and a matched real
source-app task/pane run. Helper tests are mechanism evidence only, not full row2842 acceptance,
a measured RSS result, universal zero-copy or protection against arbitrary in-place external writes.


Ticket event order is Host version/index authorization → bounded metadata registration → binary-v1
reply carrying only entry bytes and an opaque ticket → pane identity/stale-load check → Main
one-use admission → serialized ArtifactMountStore publication under the encryption conversion
lock. Registration creates no disk payload. At most64 tickets per window and256 globally live for
30seconds; lease replacement/expiry prunes them, wrong-window requests do not consume them, and
publication rechecks the lease after asynchronous work. A failed or consumed ticket is never
replayed. Explicit buffer-required permits one local binary read with fileMount disabled; it is
not a hidden network retry. No descriptor route is requested for remote or task-window panes.
