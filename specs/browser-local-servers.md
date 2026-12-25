# Browser local-server list (row 3057)

The browser pane menu has a **Local servers** section. It lists, for the window's Local Host:

- the preview URL of each running project script/dev server (`EnvironmentRunSnapshot.url`), always, and
- the TCP ports held by processes that this environment's terminals, agents or scripts started.

Choosing an entry opens `http://localhost:<port>` (or the script's own URL) in the pane. A listed port may not be a web
page; nothing is probed to find out.

## Ownership

- **Local Host** (`packages/services/src/terminal/localServerDiscovery.ts`, `ITerminalService.listLocalServers`) owns
  discovery. It reads the process table (`ps -A -o pid=,ppid=`) and the kernel's listening-socket table
  (`lsof -nP -iTCP -sTCP:LISTEN -Fpcn`) with argument arrays. It **never opens a connection** to a port and never scans
  the network or other hosts.
- A listener is listed only when it, or an ancestor within 64 levels, is a root process the environment owns: a terminal
  shell (local pty or terminal host), an agent runtime process (`collectLocalRuntimeChildProcesses`) or a running
  script (`EnvironmentProcessRunner.activePids`). Everything else on the machine is ignored.
- Entries carry the program name only (no arguments or environment, so no secrets), the port, the pid and the owner kind.
- Remote Files shells list nothing (their processes are not visible here). Remote state is never merged by path.
- **UI** (`BrowserLocalServersMenu`) reads through `IServiceAccessor.terminalService` and `environmentService`; it
  keeps no copy and reads when the menu opens.

## Turning it off

`ORVLET_PORT_DISCOVERY=0` (also `false`/`off`) or `T3CODE_PORT_DISCOVERY=0` makes `listLocalServers` return
`{ enabled: false, servers: [] }` without reading any table; the menu says "Port discovery is turned off". Script preview
URLs from running dev servers still appear.

## Verification

Executed 2026-11-05: `packages/services/test/localServerDiscovery.row3057.test.ts` (parsers, ancestry, the switch, and a
real process: a port held by a child of an owned root is listed, a port outside it is not, and the outside server saw
zero connections). Real Electron run: `tests/fixtures/browser-local-servers-real-app.row3057.mjs`.

Not run: script preview URLs with discovery off in the real app (unit-covered only).

---

# Signed local HTML preview, DPR-safe guest capture, and scoped live reload (row 3319)

Local HTML files opened in the embedded browser no longer rely on raw `file://` cross-file privileges. Instead,
Main authorizes one directory per navigation under a signed `orvlet-local-preview:` custom protocol, Main performs
DPR-safe guest frame capture and PDF export, and the renderer runs a resource-scoped live reload watcher.

## Signed local HTML preview (`orvlet-local-preview:`)

- **Owner:** Electron Main (`packages/desktop/src/main/browser-local-preview/`) owns the ephemeral 256-bit
  HMAC-SHA256 signing key (`crypto.randomBytes(32)`, never written to disk), the active directory registration table
  (TTL-bounded with LRU cap and explicit `revokeDirectory(rootDir)` / `revokeAll()`), and the protocol handler on the
  embedded browser session.
- **Per-origin isolation:** Each authorized root directory receives its own 64-hex-character HMAC-SHA256 hostname
  (`orvlet-local-preview://<hmac>/<encoded-root-file-url>/<segments...>`). Two previewed directories therefore occupy
  distinct browser origins and cannot read each other via `fetch`, DOM access, or storage. Responses send
  `Cross-Origin-Resource-Policy: same-origin` and `Referrer-Policy: no-referrer`.
- **Navigation policy (`embeddedBrowserNavigationPolicy.ts`):** `orvlet-local-preview:` is allowed for embedded
  browser navigation (never for new windows, which stay restricted to `http:` / `https:`). While the signed preview
  registry is active, raw `file://` HTML navigation is rewritten to `orvlet-local-preview:` through Main or denied if
  presented raw; non-HTML `file://` URLs remain blocked. When the registry is inactive, existing local-HTML checks
  remain backward-compatible.
- **Per-request handle validation & secret blocklist:** Every `GET` / `HEAD` request verifies the HMAC origin with
  `crypto.timingSafeEqual`, checks active non-expired registration, rejects dotfiles and blocked secret paths
  (`/.env*`, `/.git/`, `/.ssh/`, `*.pem`, `*.key`, private keys, credential files), opens the target once with
  `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` (preventing FIFO hangs and symlink escapes), verifies `realpath` containment
  inside the authorized root, verifies `(dev, ino)` equality between `lstat` and `fstat`, verifies
  `isFile() && nlink === 1 && ino !== 0` (blocking hardlink escapes), and enforces a strict response size cap (`413`
  when exceeded).
- **Headers & HTTP Range:** Responses include `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`,
  `Accept-Ranges: bytes`, and a restrictive sandbox `Content-Security-Policy` on SVG (`image/svg+xml`) and non-HTML
  subresources. Valid single-range `Range: bytes=...` requests return `206 Partial Content` with `Content-Range`;
  unsatisfiable or malformed ranges return `416 Range Not Satisfiable`. `HEAD` returns headers without reading body
  bytes.

## Main-side DPR-safe guest capture and page export

- **Owner:** Electron Main (`packages/desktop/src/main/desktopCaptureBrowserGuestPage.ts`, wired in
  `packages/desktop/src/main/desktopBrowserViewIpc.ts`) owns guest PNG capture and PDF export over IPC.
- **Host ownership & bounded timing:** Every request verifies that `guest.hostWebContents?.id === event.sender.id`
  (and main frame when present) so renderer A can never capture renderer B's guest. Captures are serialized per guest
  with a bounded deadline (`CAPTURE_DEADLINE_MS = 15_000`) and a safety release (`LATE_CAPTURE_RELEASE_MS = 30_000`)
  so hung compositor frames never deadlock IPC or permanently wedge the guest.
- **Empirical DPR crop scaling:** `resolveGuestCaptureCropRect` scales guest CSS `clip` rectangles by the empirical
  ratio `image.width / viewportWidth` and `image.height / viewportHeight`, rounding outward (`floor`/`ceil`) and
  clamping to image bounds so fractional DPR, virtual viewports, and desktop zoom never clip element edges.
- **UI helpers:** `packages/ui/src/browser-use/browserElementScreenshot.ts` waits two `requestAnimationFrame` frames
  after overlay removal before calling Main capture; `packages/ui/src/browser-use/browserPageExport.ts` exports PNG
  (via Main capture) and PDF (via Main PDF capture or webview `printToPDF`) with magic-byte validation and safe
  filenames.

## Scoped browser file live reload

- **Owner:** `packages/ui/src/browser-use/useBrowserFileLiveReload.ts` tracks only local resources actually loaded by
  the page (main HTML + DOM asset tags + recursive CSS `@import`/`url(...)` + Performance resource entries, decoding
  both `file://` and `orvlet-local-preview:` URLs), capped at 200 tracked files and 16 non-recursive watched
  directories (ignoring `node_modules` and `.git`).
- **Fingerprinting, debounce, and scroll restoration:** Resources are fingerprinted as `mtime:size:fnv1a` (using
  `IFileService.stat` and `readTextFile` for non-binary files, falling back to `mtime:size`). Changes debounce 300 ms,
  skip self-writes when `isOwnWrite` reports an unchanged or self-authored main HTML write, defer reloads while hidden
  until the tab becomes visible, and capture/restore `(scrollX, scrollY)` after reload completes.

Restored element chips match a local file by its full display URL except for the fragment.
Discard a late selector result from a different document. Exclude signed preview hosts from
favicon metadata and annotation state. A restored human tab in the shared partition offers the
same cookie controls as a new shared tab. The recovery store refuses an entire navigation
history if any entry is local or names the signed scheme. This includes inactive entries.
Restoring a saved local tab authorizes its display path again and refuses remote workspaces.
Eviction at the open-tab limit still closes the chosen tab.

## Verification (row 3319)

The shared human browser partition registers the signed scheme before navigation. Main owns
local entry authorization and file loading. Only the owning renderer may request a load
through the platform bridge. The address bar, history and tab state use the original file URL,
so a restored tab obtains a new authorization. A human tab using the explicit shared partition
keeps local preview and export when restored. When a local tab leaves memory, discard Chromium
history containing local URLs and keep only the display address for recovery. Before restoring
that address, Main confirms the shared session and local human owner and authorizes it again.
Use the browser's parsed scheme when checking a restored URL or an entry in Chromium history.
Whitespace and control characters ignored by the URL parser must never turn a local address into
an unrestricted navigation. Never restore a wrapped or malformed local address, or cache a
temporary preview host even when split across lines. A normal web page with a title beginning
with "File:" still keeps its history. Reject local addresses inside nested view-source, blob and
filesystem URLs even when the nested scheme starts with control characters.
In-page style edits, comments and picked elements use the same file address, including its query.
They must still refuse to apply to a different page. Guest-supplied resource URLs never authorize
new directories. Use separate bounded records for served HTML documents and their assets so an asset-heavy
page can still watch its HTML. Watch only resources served through the current signed directory and stop
watching on navigation. A remote workspace cannot acquire a local file watch from its path.

The browser menu offers PNG and PDF export on eligible ready pages. Both use Main capture,
validate the result and open the native save dialog. A cancelled save leaves the file alone.
The element picker uses the same guest capture with a CSS clip after the overlay has gone.
An expired selection cannot attach an image to another task.

CPU-only unit tests include `packages/desktop/test/browserLocalPreviewAndCapture.row3319.test.ts` and
`packages/ui/test/htmlSourceEditAndLiveReload.row3319.test.tsx`. Exercise an actual desktop window with disposable HTML, CSS and image fixtures.
Verify scroll after a loaded resource changes, no reload for unrelated edits, a cropped element,
PNG and PDF saves, and source-preserving visual edits to an element without an ID.
