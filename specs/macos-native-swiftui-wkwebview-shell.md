# Native macOS workbench shell

OrvletMac is an Apple Silicon SwiftPM application targeting macOS 15. It hosts the existing
web workbench in a WKWebView with a SwiftUI window, AppKit titlebar and native commands. The
bundle needs the web and server assets, the local Node runtime and the existing agent bundle.
The shell keeps its own stable application data root under Application Support (`OrvletMac`)
by default during development and never modifies or deletes an existing Electron `Orvlet`
profile; explicit opt-in migration copies data non-destructively with an atomic SHA-256
manifest receipt and full rollback verification.

## Process and session ownership

Each independent main workbench window owns its own `HostProcessSupervisor`, `WKWebsiteDataStore`
(`.nonPersistent()`), `OrvletWebViewCoordinator`, and `HostEndpoint`. The Swift shell owns the
window registry, WebKit lifecycle, native affordances and HTTP child processes. Each Local Host
owns its window's workspaces, permissions, tasks, persistence and agent communication over stdio.
The existing replayable web WebSocket admission remains authoritative, including its restricted
operations.

`WindowRegistry` is the single owner of open window metadata (`WindowDescriptor`: stable `windowId`,
`role`, `workspaceKey`, optional `taskId`, persisted frame with display-safe clamping across
restarts), focused-window routing, and aggregated Dock badge and Dock/menu-bar task summaries across
all open main windows. Closing one main window stops only that window's Local Host, cancels only its
pending native actions, closes task pop-outs bound to its Host, and removes only its badge and task
summary contribution, leaving all other open main windows' Hosts, tasks, badges and pending actions
intact. App commands (`WorkbenchCommands`), notifications, `orvlet://` deep links, Finder opens,
Services and Handoff route to the active/key main window (or most recently focused main window),
creating or restoring one when none exist.

The supervisor pins each child to 127.0.0.1 and requests PORT=0. The server binds an ephemeral
port and announces the actual listener on stdout. The supervisor accepts only the matching
child's readiness line for an exact IPv4 loopback origin, with bounded startup time.
It generates independent 256-bit random hex values for the authentication token and one-time
login code and sends both as a single line on stdin. Neither value is in argv or the environment.
The WKWebView uses the existing one-time login at `/?login=<code>`, receives the HTTP-only
session cookie and follows the redirect to `/`. The code is spent after that first request.
The shell never logs the bootstrap URL. Each main window's disposable WebKit data store retains
the cookie for reloads and for auxiliary windows attached to that same host generation. No shell
history or cookies migrate across launches.

Quit tears down every owned child with SIGTERM, a bounded grace period, then SIGKILL if needed,
and waits for reaping before completing termination. Deinitialization uses the same teardown.
Host exit revokes that window's bridge and presents a manual retry. A renderer crash can reload
the existing authenticated endpoint once per host generation. A subsequent renderer failure
requires explicit recovery. Neither host nor renderer recovery replays native requests from a
stale page.

### Auxiliary window roles and opt-in native window tabbing

Main windows can open additional independent main windows (`openNewMainWindow({ workspaceKey? })`)
and auxiliary native windows (`openAuxiliaryWindow({ role, taskId? })`) that reuse the shared React
views on the owning main window's Local Host without spawning a second Host:

- `quick-entry`: floating non-activating `NSPanel` (`[.nonactivatingPanel, .titled, .fullSizeContentView]`,
  `.floating` level, `[.canJoinAllSpaces, .fullScreenAuxiliary]`).
- `task`: task pop-out `NSWindow` attached to the owning main window's Local Host.
- `resource-manager`: Resource Manager `NSWindow` for local system telemetry.
- `companion-pet`: lightweight floating overlay `NSPanel`.

Each window role enforces strict **role-scoped bridge admission** both in the injected bootstrap
allowlist and in Swift's `WKScriptMessageHandlerWithReply` admission gate: auxiliary roles can call
only the narrow subset of bridge methods explicitly permitted for that role and are refused all
main-window or app-wide operations.

Opt-in native macOS window tabbing (`setNativeWindowTabbing({ enabled })`, off by default) applies
exclusively to independent main windows (`window.tabbingIdentifier = "tools.orvlet.main-window"`,
`window.tabbingMode = enabled ? .automatic : .disallowed`). All auxiliary windows explicitly enforce
`window.tabbingMode = .disallowed` with no tabbing identifier. `⌘T` remains strictly owned by the
in-workbench tab bar (`newTab`), and untabbed windows never show an always-visible second tab strip.

## WebKit trust boundary

The document-start script installs the frozen `window.__orvletMacBridge` in the main frame
at the exact bound origin with only the methods and events permitted for that window's role.
`WKScriptMessageHandlerWithReply` also checks the sending frame, origin, window role allowlist,
current navigation generation, running host and WebKit session cookie before accepting
its typed JSON request. A request has a fixed method and parameter object. Responses carry a
typed result or a rejected promise. Native events use a fixed event vocabulary, originate in
the window owner and are admitted after the renderer signals readiness. Results from a
superseded document are discarded. This contract grants no server-side authorization or
tool approval.

Isolated unprivileged browser guests (`browserGuestCreate`, `browserGuestNavigate`,
`browserGuestDestroy`) run in a dedicated `WKWebView` backed by a fresh
`WKWebsiteDataStore.nonPersistent()` with zero user scripts, zero `WKScriptMessageHandler`
registrations, and zero workbench bridge injection. Guest navigation allows only `http`, `https`,
and `about:blank` outside the workbench loopback origin; disallowed schemes (`file`, `javascript`,
`data`, `orvlet`), popups, downloads, media capture, and geolocation are denied, and all guests are
destroyed on window reload, revocation, or close.

Only the exact loopback origin stays in the workbench, plus same-origin `blob:` subframes
(`blob:http://127.0.0.1:<port>/...`, never main-frame or cross-origin blobs) so local PDF and
artifact previews render inside WKWebView without admitting untrusted origins. User-activated
main-frame and popup links with http, https, mailto or maps schemes, and user-activated `http`,
`https` or `mailto` links clicked inside trusted local same-origin or same-origin `blob:` subframes
(such as local PDF previews), are passed to NSWorkspace without navigating the workbench or
subframe. Non-user-activated subframe navigations and denied schemes (including file and javascript)
remain cancelled. Cross-origin redirects, frames and popups cannot load privileged content in the
workbench. Native paths must be absolute and free of traversal components, control characters and
alternate separators.

## Native operations

- NSOpenPanel selects folders and files. NSSavePanel writes explicitly supplied bytes to the
  user-selected file. NSWorkspace opens allowed URLs, local files and Privacy & Security panes,
  and reveals items in Finder. A native confirmation precedes opening potentially executable
  files. Quick Look uses QLPreviewPanel, verifies file readability and panel availability, and
  returns an explicit `BridgeOperationResult` (`success` and optional `error`). `shareLocalFile`
  validates an absolute local regular file path (rejecting missing files, directories, symlinks,
  remote paths, traversal, and unreadable paths) and presents an owner-window
  `NSSharingServicePicker`, cleanly handling cancellation or window close during presentation.
- Local document proxy (`setRepresentedFilename`) validates existing local paths off Main and
  binds `window.representedURL` while preserving the status-first window title; `null`, remote,
  missing, invalid, or reloaded/settings contexts clear `window.representedURL = nil`.
- Native print and vector PDF export: `printPageToPdf` serializes concurrent jobs and invokes
  `WKWebView.pdf(configuration:)` (`createPDF(configuration:)`) on a clean offscreen print-only
  `WKWebView` (disposable data store, JavaScript disabled, external navigation blocked) when
  printable HTML is supplied (such as presentation slides from `pptx-preview-viewer.tsx`) or on
  the active `WKWebView` otherwise, returning bounded PDF bytes. `printDocument` uses
  `WKWebView.printOperation(with:)` (`showsPrintPanel = true`) on a clean print-only `WKWebView`
  when `html` is supplied or on the current `WKWebView`, presented as a sheet on the owner window,
  reporting cancellation cleanly and keeping `⌘P` reserved for Quick Open File.
- LocalAuthentication verifies high-risk approval (`confirmHighRiskApproval`) and app lock
  (`verifyAppLock`) with Touch ID or the device-owner password (`touchIDAuthenticationAllowableReuseDuration = 0`).
  Failed, locked-out, unavailable, or cancelled verification fails closed honestly (`authenticated: false`,
  explicit `method`, `cancelled`, and sanitized `error`) without synthesizing approval. The existing
  tool decision remains with the agent runtime.
- `keychainStatus` runs a non-interactive macOS Security probe (`kSecUseAuthenticationContext` with
  `LAContext.interactionNotAllowed = true`, off Main) and reports
  `{ available, backend: "macos-keychain" | "unavailable" }`. `voiceCapabilities` checks
  bundle resources off Main for an executable `orvlet-voice` helper (`Contents/Resources/voice/orvlet-voice`
  or `Contents/Resources/orvlet-voice`) and reports `{ nativeHelperAvailable, webSpeechFallback: true }`.
- UNUserNotificationCenter posts opted-in task notifications, respects per-event foreground
  presentation (`deliverWhenActive`), sound (`playSound` and validated `soundChoice`),
  background Dock bounce (`dockBounce`), optional bounded actionable buttons (`actions`, max 4,
  supporting `default`, `destructive`, `authenticationRequired`, and `textInput` via
  `UNNotificationCategory` / `UNNotificationAction` / `UNTextInputNotificationAction`), optional
  `requestId`, and `redactWhenLocked` lock-screen/locked-session redaction (stripping task content
  and interactive actions while locked and using lock-screen placeholder previews with
  authentication-required actions). Clicked actions and text replies route back to the owning
  window via the `taskNotificationAction` event (`{ taskId, requestId?, actionId, replyText? }`),
  and default notification clicks route to the owning window (or active main window) via
  `taskNotificationClick`. The app bundle stages `task-notification-pop.mp3` and `classic-chime.wav`
  directly under `Contents/Resources/` (where macOS `UNNotificationSound(named:)` searches) so
  `UNNotificationSound(named:)` plays the chosen bundled sound (`default` or `classic`) or macOS
  system sound (`system:<Name>`), or stays silent for `none`. Custom imported sounds
  (`file:<uuid>.<ext>`, validated as a strict UUID basename with no path separators or traversal)
  resolve regular non-symlink audio files under `~/.orvlet/notification-sounds/` (and app fallback
  sound directories) and play via `NSSound` while keeping the posted `UNNotification` silent so
  sounds do not double-play; if the custom file is missing or unreadable, playback falls back to the
  bundled default sound. `WindowRegistry` aggregates the Dock badge across all open main windows,
  and each window performs requested AppKit haptics.
  Haptic feedback (`triggerHapticFeedback`) is gated in `nativeMacBridge.ts` (and defended in Swift)
  on user preference (`hapticFeedback`), system or app Reduce Motion
  (`prefers-reduced-motion: reduce` / `data-reduce-motion="reduce"`), window focus
  (`document.hasFocus()` / key window), and a conservative cooldown (~75 ms) matching Electron's
  `desktopHaptics.ts`.
- Cached first themed frame and reversible profile migration:
  - `ThemeBackdropCache` persists the last resolved themed canvas hex (`#rrggbb`) and appearance
    (`light` | `dark` | `dim`) reported by `syncThemeBackdrop` locally (`0600` atomic JSON) and
    paints the `NSWindow` background, `WKWebView.underPageBackgroundColor`, and `WorkbenchWindow`
    startup shell immediately on frame 1 so cold launch never flashes an unstyled white or gray
    window.
  - `ProfileMigrationEngine` preserves `~/Library/Application Support/OrvletMac` by default during
    development and provides an explicit, non-destructive, reversible migration from an Electron
    `Orvlet` data root: it validates distinct non-nested directories, skips Chromium runtime lock/cache
    artifacts and symlinks, stages and SHA-256 verifies every copied file, backs up overwritten target
    files, writes an atomic manifest receipt (`profile-migration-receipt.json`), and supports full
    rollback with SHA-256 restoration and source-integrity verification without ever modifying or
    deleting the Electron source profile.
- IOKit `IOPMAssertionCreateWithName` (`kIOPMAssertionTypePreventUserIdleSystemSleep`) keeps the
  Mac from idle sleeping only while `Keep awake while tasks run` is enabled and at least one task
  or background run is active, and releases the assertion immediately when idle, toggled off,
  reloaded, or quitting.
- AppKit owns theme, fullscreen, title (`setWindowTitle`, synced with status-first window titles),
  window closing (`closeWindow` -> `window?.performClose(nil)`, wired from `DesktopCommandIds.CloseWindow`
  so `⌘W` closes the active side-pane tab first and falls through to closing the window), and
  WKWebView page zoom (`getDesktopZoomLevel` / `setDesktopZoomLevel` and zoom desktop commands).
  SwiftUI menu commands preserve standard macOS Edit (`CommandGroup(after: .textEditing)` so
  Undo/Redo/Cut/Copy/Paste/Spelling/Substitutions/Writing Tools/Emoji/Speech stay intact) and the
  native Help search field (`CommandGroup(before: .help)`). Configurable menu shortcuts sync
  dynamically from user rebindings (`syncMenuShortcuts` via `syncAppSettings`)—supporting explicit
  unbinding and default yielding—and suppress menu accelerators while recording a shortcut
  (`setShortcutRecording` via `setShortcutRecordingActive`). Menu commands dispatch through the
  workbench's existing task, folder, tab, view, window, help, and settings listeners
  (`toggleSidebar`, `openCommandCenter`, `toggleTerminal`, `findInTask`, `openAgentManager`,
  `openNotificationCenter`, `showKeyboardShortcuts`, `openSettings`), validated against the shared
  `isWindowShortcutCommandId` allowlist. Native file drops emit `filesDropped` with validated
  absolute paths; `nativeMacBridge` connects `filesDropped` to `platform.getPathForFile` (for
  Finder drag-and-drop into DOM targets such as the composer and sidebar) and exposes
  `onFilesDropped`. Folder-only drops use the existing workspace-path listener.
- Finder file/folder opens, macOS Services, `orvlet://` links, and Handoff:
  - `AppDelegate.application(_:open:)` separates `file://` URLs from `orvlet://` URLs. Validated
    local folders open via `openWorkspacePath` (queued until `notifyRendererReady` on cold start);
    validated local regular files (excluding `.mcpb`/`.dxt`) queue in a bounded `OpenedFilesQueue`
    (max 20 distinct paths) and notify the renderer via `openedFilesAvailable` / `takeOpenedFiles`,
    which filters for still-existing regular files and attaches them to an unsent draft.
  - `AppDelegate` registers an `NSServicesProvider` (`sendTextToOrvlet` and `sendFilesToOrvlet`,
    declared in `Info.plist` `NSServices`). `sendFilesToOrvlet` routes validated file/folder URLs
    through the same open-files path; `sendTextToOrvlet` writes bounded plain text (<= 1 MiB) to a
    private `0700` file and enqueues it for draft attachment without ever auto-executing.
  - `orvlet://` deep links (`specs/orvlet-links.md`) are registered via `CFBundleURLTypes` in the
    built `OrvletMac.app` bundle. Untrusted `orvlet://` URLs (<= 96 KiB, no credentials/port or
    control characters) queue at most 10 newest links in a bounded `OrvletDeepLinkQueue` without
    logging link text, activate the window, and emit `orvletLinksOpened`. The renderer drains
    pending links atomically via `takePendingOrvletLinks`: share links (`recipe`, `extension`,
    `ssh`, `new`) parse via `@orvlet/shared`'s `parseOrvletShareLink`, while
    `orvlet://shortcuts/ask` (and `orvlet://shortcuts/new-task`, `search`, `open-task`) parse via
    `@orvlet/shared/shortcuts-spotlight`'s `parseShortcutUrl`—converting `ask` into a confirmation
    sheet draft (`OrvletLinkHost`) so nothing runs without user confirmation, routing `search` to
    `onShortcutOpenSearch`, and routing `open-task` to `onTaskNotificationClick`.
  - Task-only Handoff (`app.orvlet.task`, declared in `Info.plist` `NSUserActivityTypes`):
    `syncActiveTaskSession` publishes or invalidates an `NSUserActivity` carrying only
    `userInfo["taskId"]` (no prompts, transcripts, or paths), invalidated on reload/close/quit.
    `AppDelegate.application(_:continue:restorationHandler:)` validates continued `app.orvlet.task`
    (and Core Spotlight `orvlet-task:`) activities and opens the task via `taskNotificationClick`.
- Login Item, Dock menu, and opt-in Status Item:
  - `getOpenAtLoginState` / `setOpenAtLogin` wrap `SMAppService.mainApp`, mapping `.enabled`,
    `.notRegistered`, and `.requiresApproval` into `OpenAtLoginState` for packaged `.app` bundles
    while returning `supported: false` without mutating OS state in unpackaged builds.
  - `syncWindowTaskMenuSummary` accepts a bounded per-window task summary (`waiting`, `running`,
    `unread`, `recent`, max 10 entries per section, single-line titles <= 80 chars, never logged)
    that drives `AppDelegate.applicationDockMenu(_:)` and the opt-in `NSStatusItem` menu-bar extra
    (toggled via `showInMenuBar` -> `setMenuBarExtraEnabled`, off by default). Clicking a waiting
    task activates Orvlet and opens that task for review; native menus never auto-approve tools.
- Privacy-safe Instruments tracing: `OrvletSignposts` (`os.OSSignposter`, subsystem
  `"tools.orvlet.native-mac"`, category `"lifecycle"`) records intervals and events for
  `appLaunch`, `hostStart`, `hostReady`, `firstWebViewCommit`, `panelPresent`, and `hostRecovery`
  with zero PII, file paths, or prompts (see `specs/performance-tracing.md`).
- First-run onboarding and settings respect host capabilities: because `OrvletMac` does not expose
  the Electron Python training bridge (`platform.trainAndExport`), `WelcomeCard` omits its
  "Training tools can be added later in Models." footnote there, so it promises nothing the shell
  cannot do. The card shows no setup profile choice in any host: the profile is chosen only on the
  Train tab's Install profile card (`specs/onboarding-setup-profiles-row-2432.md`). Because `OrvletMac` runs a Local Host on this Mac,
  local Claude session import is enabled in onboarding and Settings → Migration (`isDesktop ||
  isMacDesktop`). When the built-in Orvlet Engine is unavailable in the current shell,
  `FirstModelCard` omits the **Get it** download button and promotes **Use a cloud model**, and
  Settings → Local models explains honestly that the built-in Orvlet Engine is not included in the
  native OrvletMac shell and points to Ollama, LM Studio, or cloud providers.
- Local system statistics (`getSystemTelemetry`, exposed on `IPlatformService` by `nativeMacBridge`)
  include thermal state, Low Power Mode, physical memory, free VM
  pages, active CPU count, and the Apple Silicon M1–M# hardware acceleration profile (including
  flagship M5 Max 128 GB detection, safe wired UMA limit, primary/FIM/RAM-KV budgets, Metal IO
  default, prefill chunk size, and FM #56 QMV draft cap; see
  `specs/apple-silicon-hardware-acceleration-m5max.md`). The supervisor propagates those tuned
  hardware-acceleration environment defaults (`ORVLET_ENGINE_METAL_IO`,
  `MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS`, `ORVLET_ENGINE_PREFILL_CHUNK_SIZE`,
  `ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS`, `ORVLET_ENGINE_KEEP_CACHE_IN_RAM`,
  `ORVLET_ENGINE_ANE_OFFLOAD`, `ORVLET_ENGINE_WIRED_LIMIT_BYTES`) to the Local Host child. Native
  macOS marks `os_proc_available_memory` unavailable, so the shell uses the public Mach host
  statistics API. A DispatchSource publishes warning and critical memory pressure within the window,
  wired through `onMemoryPressure` on `IPlatformService`.
  These values are never uploaded.

## Native speed, bundle diet, and 120 Hz ProMotion upgrades (MAC-20 to MAC-24)

To replace Electron on Apple Silicon Macs without discarding the `@orvlet/ui` React workbench or
`@orvlet/services` orchestration, `OrvletMac` adds five focused native-speed and footprint
guarantees:

- **MAC-20 Instant-paint parallel launch and protocol cache policy:** `openNewMainWindow` begins
  `WorkbenchWindowModel.start()` immediately alongside `NSWindow` presentation rather than waiting
  for the first SwiftUI `.task` layout pass. `StartupAccelerationPolicy` uses
  `URLRequest.CachePolicy.reloadIgnoringLocalCacheData` strictly for one-time `/?login=<code>`
  bootstrap URLs so spent tokens are never cached, while non-login workbench and reload requests use
  `.useProtocolCachePolicy` so immutable hashed `/assets/*` bundles served with
  `Cache-Control: public, max-age=31536000, immutable` stay resident in WebKit's memory cache.
- **MAC-21 Pure-SwiftUI instant Quick Entry (`<16 ms`, zero `WKWebView`):** By default, the floating
  `.quickEntry` `QuickEntryPanel` renders a pure-SwiftUI `NativeQuickEntryView` backed by
  `QuickEntryModel` instead of spawning an auxiliary `WKWebView`. Submitting a prompt routes through
  `WorkbenchWindowManager.submitNativeQuickEntry(...)` using `ServicesTextPolicy` (staging the
  prompt in a private `0700` file for draft prefill in the owning main window without ever
  auto-executing). Setting `ORVLET_MAC_QUICK_ENTRY_WEBVIEW=1` preserves opt-in fallback to the
  auxiliary web Quick Entry view for regression comparison.
- **MAC-22 Runtime bundle diet and single canonical notice file:** `scripts/build-orvlet-mac-app.mjs`
  prunes build-time-only C/C++ packages (`nan`, `node-addon-api`, `buildcheck`, `node-gyp`) and
  C/C++ source/header/trampoline trees (`koffi/src`, `koffi/vendor`, `koffi/lib`, `node-pty/src`,
  `node-pty/deps`, `cpu-features/deps`, `*.cc`, `*.cpp`, `*.h`, `*.gyp`, `*.gypi`, `*.inc`) from
  staged runtime `node_modules` while preserving all `.node` binaries, `.js`/`.cjs`/`.mjs` runtime
  files, `package.json`, and `LICENSE*`/`NOTICE*` files. It deduplicates `THIRD-PARTY-NOTICES.md` to
  a single canonical `Contents/Resources/THIRD-PARTY-NOTICES.md` instead of staging three duplicate
  copies under `web/`, `agent/`, and `server/`. `scripts/audit-orvlet-mac-bundle.mjs` audits bundle
  byte breakdowns and reports duplicate notices, build-only artifacts, `.map` files, and non-arm64
  binaries.
- **MAC-23 Clean-room Metal terminal island ABI (`libghostty-vt`):** `NativeTerminalIslandContract`
  in `OrvletMacCore` defines the pure-Swift capability probe, ABI version contract, `8.33 ms`
  (120 Hz ProMotion) frame-budget pacing metrics, and safe fallback policy when `libghostty-vt` is
  not staged in `Contents/Frameworks` or `Contents/Resources/helpers`, allowing surgical native
  Metal terminal panes without modifying core workbench state ownership.
- **MAC-24 WebKit parity and 120 Hz ProMotion stream coalescing:** `@orvlet/ui` guards backdrop
  blur utilities for both `backdrop-filter` and `-webkit-backdrop-filter`, adds CSS
  `content-visibility: auto` containment classes for long transcripts/logs, and provides a
  120 Hz `requestAnimationFrame` delta coalescer (`packages/ui/src/lib/rafStreamBatcher.ts`) that
  batches streaming chunks to at most one UI commit per frame with immediate flush on completion.
- **MAC-25 Deep runtime diet, V8 compile cache, loopback asset cache, UI code-splitting, and live 120 Hz terminal coalescing:**
  - `scripts/audit-orvlet-mac-bundle.mjs` and `scripts/build-orvlet-mac-app.mjs` additionally prune
    macOS-dead runtime artifacts from staged `node_modules` (Windows `node-pty/third_party/conpty`,
    redundant `node-pty/bin` and `node-pty/build/Makefile`/`gyp-mac-tool` while preserving the loaded
    `darwin-arm64` native module and `spawn-helper`, `node-forge/dist` browser UMD bundles,
    `yaml/browser`, `hono` non-Node edge adapters + `*.tsbuildinfo`, `*.test.*`, and `README.md`,
    while preserving every `LICENSE*`/`NOTICE*` file).
  - `HostProcessSupervisor` supplies `NODE_COMPILE_CACHE=<storageRoot>/.orvlet/cache/node-compile-cache`
    (unless the user set `NODE_COMPILE_CACHE` or `NODE_DISABLE_COMPILE_CACHE`) so staged Node `26.12.0`
    reuses V8 bytecode caches on warm boots for both `entry-http.js` and `agent/orvlet.cjs`, matching
    `buildAgentCompileCacheEnv` in `specs/standalone-desktop.md` while keeping user shell commands clean.
  - `packages/server/src/http.ts` caches immutable hashed static assets and `mtimeMs`-validated
    `index.html` in a bounded loopback RAM cache (`<= 16 MiB` total, `<= 2 MiB` per entry) with `ETag`
    and `304 Not Modified` responses so `WKWebView` reloads and auxiliary windows avoid repeated disk I/O.
  - `@orvlet/ui` and `@orvlet/web` lazy-load off-first-paint modal dialogs (`ProjectAuthoringHost`,
    `App` command/document dialogs), secondary side panes (`AnimatedSidePanePanel`), and heavy
    previewers (`SplatPreviewContent`, `SoundProjectPreviewContent`), eliminate Vite
    `[INEFFECTIVE_DYNAMIC_IMPORT]` collisions (`designShare`), and keep `index.html` `modulePreload`
    focused on CSS so initial loads do not flood HTTP/1.1 with speculative JS module preloads.
  - `TerminalSession` coalesces bursty PTY output (`> 64` bytes) at 120 Hz ProMotion via
    `createRafStreamBatcher` while keeping interactive keystroke echoes synchronous (`<= 64` bytes)
    and flushing synchronously on `onDynamicExit` and `dispose`.
  - `ConversationTimeline` fences virtualized history layout with CSS containment
    (`contain: layout style size` on the virtualized history list and `contain: layout style` on
    frozen virtualized turn rows) so long-history streaming layout cost stays flat (`O(1)`),
    `ConversationTurnGroup` defers the completed-turn `turn-meta-line` footer while `unit.isRunning`,
    and `MessageResponse` keeps block-trailing streaming whitespace inside the final reveal `<span>`
    so Blink never reports synthetic layout shifts on collapsed trailing text nodes.

## Build and verification

The app builder assembles and signs the app (ad-hoc by default, or hardened runtime when
`ORVLET_MAC_SIGN_IDENTITY` is set). Under hardened runtime, the pure-Swift `OrvletMac.app` host
executable and nested native helpers receive minimal hardened-runtime entitlements
(`packages/desktop/build/entitlements.native-helper.plist`, with no `allow-jit` or
`allow-unsigned-executable-memory`), while V8 JIT entitlements
(`packages/desktop/build/entitlements.mac.inherit.plist`) are applied exclusively to the staged
`Contents/Resources/bin/node` runtime binary when `--with-runtime` is used. Its native executable
must report minimum macOS 15.0 and link only Apple system libraries. Building and testing the shell
requires no GPU workload or live GUI launch. CPU tests cover bridge input, navigation, process
supervision, the server port, the browser adapter and app-builder staging/signing policy. Runtime
notification consent, Touch ID, WebKit lifecycle, end-to-end workbench operation and measured idle
memory need live qualification.

In `--bundle` mode the qualification CLI verifies the signature of the Swift executable,
each staged helper and the optional Node runtime before reading that target's entitlements.
A verified signature can have an empty entitlement set. If verification or extraction fails,
or the platform cannot inspect signatures, the report identifies the target and exits with a
failure. The `--dry-run` source audit works without macOS signing tools.

With the checkout's Node and dependencies installed, build the assets and assemble the app:

```sh
pnpm --filter @orvlet/web build
NODE_ENV=production pnpm --filter @orvlet/server exec tsup
pnpm --filter '@orvlet/bootstrap...' run build
pnpm --filter @orvlet/cli build:desktop-agent
node scripts/build-orvlet-mac-app.mjs --with-runtime
```

With `--with-runtime`, the builder stages the bundled Orvlet guide at
`Contents/Resources/agent/packages/orvlet-guide-plugin`. The agent can seed its commands and
skills, including `skill-creator`, from this directory on a fresh offline profile. The package
includes its plugin manifest, supporting files and license notices.

The builder uses the local Apple Silicon Node executable and preserves its license and the
workbench's third-party notices. The output is `apps/orvlet-mac/dist/OrvletMac.app`. Build without
`--with-runtime` to produce the shell-only bundle for size and linkage checks.
