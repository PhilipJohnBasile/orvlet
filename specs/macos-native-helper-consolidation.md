---
id: macos-native-helper-consolidation
type: module-design
status: active
title: macOS Native Swift Helper Consolidation (orvlet-mac-kit), Quick Look Bridge, and E-Core QoS Probe
references: [standalone-desktop, desktop-app-lock-v153-row-1025]
tags: [macos, swift, helper-consolidation, quicklook, local-authentication, haptics, qos, pure-cpu]
---

# macOS Native Swift Helper Consolidation (`orvlet-mac-kit`), Quick Look Bridge, and E-Core QoS Probe

## 1. Goal and Scope

Orvlet previously shipped many separate standalone Mach-O Swift helper binaries in `Contents/Resources/`, including duplicate LocalAuthentication helpers (`orvlet-app-lock` and `orvlet-device-owner-auth`) and small system utilities (`orvlet-haptics`, etc.). Each separate executable duplicates Swift runtime glue, adds codesigning and notarization overhead, and pays repeated `dyld` cold-start cost.

This specification defines:

1. **Consolidated Multi-Subcommand SwiftPM Utility (`orvlet-mac-kit`)** in `packages/desktop/native/mac-kit/` targeting `.macOS(.v15)`:
   - Consolidates non-TCC / shared macOS system utilities into one Apple Silicon Mach-O executable with subcommands: `auth`, `quicklook`, `haptics`, `system-qos`, and `--help` / `--version`.
   - Strictly preserves macOS least-privilege TCC boundaries by keeping TCC-sensitive helpers (`orvlet-engine`, `orvlet-voice`, `orvlet-apple-data`, `orvlet-computer-use`) as independent binaries.
2. **Release Build & Binary Verification Script** (`packages/desktop/scripts/build-mac-kit.mjs`):
   - Compiles with `swift build -c release -Xlinker -dead_strip`, strips local symbols with `strip -x`, verifies `otool -l` reports `minos 15.0` and `otool -L` reports Apple system libraries only, and stages into `packages/desktop/resources/mac-kit/orvlet-mac-kit` (build artifacts are never committed to Git).
3. **Desktop Main Process Integration**:
   - `packages/desktop/src/main/desktopAppLockAuthenticator.ts` prefers `orvlet-mac-kit auth` when present and executable, seamlessly falling back to existing `orvlet-app-lock` / `orvlet-device-owner-auth` helpers and finally to Electron's Touch ID prompt.
   - `packages/desktop/src/main/macQuickLookBridge.ts` provides a pure-CPU, async-only (`execFile`, zero synchronous I/O) TypeScript bridge to `orvlet-mac-kit quicklook` with strict fail-closed path and extension allowlist checks and an injectable executor seam.

## 2. Ownership, Boundaries, and TCC Isolation

- **Least-privilege TCC separation**:
  - `orvlet-mac-kit` holds no microphone, camera, screen recording, Accessibility, Calendar, Contacts, Mail, or Reminders TCC usage descriptions and must never absorb `orvlet-engine`, `orvlet-voice`, `orvlet-apple-data`, or `orvlet-computer-use`.
- **Single owner per capability**:
  - Desktop Main owns process spawning, timeout enforcement, cancellation, and path admission for `orvlet-mac-kit` invocations.
  - `desktopAppLockAuthenticator.ts` remains the single authenticator client for app lock (`specs/desktop-app-lock-v153-row-1025.md`); it does not introduce a second lock-state owner.
  - `macQuickLookBridge.ts` is stateless and Electron-free; callers pass explicit file paths, helper paths, and optional confinement roots.
- **Explicit layer boundaries**:
  - `packages/desktop/src/main/desktopAppLockAuthenticator.ts` and `packages/desktop/src/main/macQuickLookBridge.ts` use Node.js asynchronous APIs only (`node:child_process`, `node:fs/promises`, `node:path`) and never import UI, service implementations, or repositories.
  - `orvlet-mac-kit` communicates over standard input/output (single-line sorted-keys JSON) and exit codes only; it never opens sockets or makes network requests.

```text
Main process caller
  ├── desktopAppLockAuthenticator
  │     ├── 1. orvlet-mac-kit auth status|authenticate (preferred)
  │     ├── 2. orvlet-app-lock status|authenticate (fallback)
  │     ├── 3. orvlet-device-owner-auth status|authenticate <reason> (fallback)
  │     └── 4. Electron systemPreferences.promptTouchID (fallback)
  └── macQuickLookBridge (async lstat/realpath + extension allowlist + bounds)
        └── execFile(orvlet-mac-kit, ["quicklook", ...]) -> E-core .utility QoS PNG JSON
```

## 3. Consolidated CLI Contract (`orvlet-mac-kit`)

All structured responses emit a single UTF-8 JSON object terminated by `\n` with sorted keys. Unknown subcommands or malformed arguments fail closed with exit status `64`.

### 3.1 `auth`

Unifies LocalAuthentication handling from `orvlet-app-lock` and `orvlet-device-owner-auth`:

- Evaluates `.deviceOwnerAuthenticationWithBiometricsOrCompanion` (available on macOS 15.0+) with automatic fallback to `.deviceOwnerAuthentication` and `touchIDAuthenticationAllowableReuseDuration = 0`.
- Default format (`--format app-lock`, matching `orvlet-app-lock`):
  - `orvlet-mac-kit auth status`: prints `{"available":<bool>,"method":"touchID"|"opticID"|"password"|"none","ok":true}` and exits `0`. Never shows UI.
  - `orvlet-mac-kit auth authenticate [--reason <text>]`: prompts via macOS LocalAuthentication (default reason `"unlock Orvlet"`), prints `{"ok":true}` (exit `0`) or `{"ok":false,"error":"cancelled"|"unavailable"|"timeout"|"failed"}` (exit `1`). Closing `stdin` or receiving `SIGTERM` invalidates the `LAContext` and reports `"cancelled"`. Bounded by a 120-second timeout.
- Device-owner format (`--format device-owner`, matching `orvlet-device-owner-auth`):
  - `orvlet-mac-kit auth --format device-owner status`: prints `{"available":<bool>,"biometry":"touchID"|"none"|"other"}` and exits `0`.
  - `orvlet-mac-kit auth --format device-owner authenticate <reason>`: prints `{"method":"biometrics-or-companion"|"device-owner","result":"success"}` (exit `0`) or `{"code":<int>,"result":"cancelled"|"failed"|"unavailable"}` with exit codes `1` (cancelled), `2` (failed), `3` (unavailable), or `64` (invalid request).

### 3.2 `quicklook`

Generates a PNG preview thumbnail using `QuickLookThumbnailing` (`QLThumbnailGenerator`) dispatched on `DispatchQueue.global(qos: .utility)` (Apple Silicon Efficiency cores):

- Usage: `orvlet-mac-kit quicklook <file-path> [--size <64..2048>] [--scale <1..3>] [--output <png-path> | --base64]`
- Fail-closed validation before calling `QLThumbnailGenerator`:
  - Rejects empty paths, relative paths, NUL bytes, and raw `..` path traversal segments.
  - Resolves symlinks (`realpath`) and verifies the resolved target exists and is a regular file (rejects directories, sockets, FIFOs, devices, and broken symlinks).
  - Enforces integer `--size` in `64...2048` (default `512`) and finite `--scale` in `1.0...3.0` (default `2.0`).
  - When `--output` is supplied, validates an absolute non-traversal output path whose parent is an existing directory and whose target is not a symlink. Otherwise encodes PNG bytes as base64 (bounded to 16 MiB).
- Output:
  - Success (exit `0`): `{"bytes":<int>,"height":<int>,"mimeType":"image/png","ok":true,"outputPath":"..." | "pngBase64":"...","qosClass":"utility","width":<int>}`
  - Failure (exit `64` for validation errors, `1` for generation/I/O errors): `{"error":"<code>","message":"<safe English reason>","ok":false}`

### 3.3 `haptics`

Matches `packages/desktop/native/haptics/main.swift`:

- Usage: `orvlet-mac-kit haptics <alignment|levelChange|generic>`
- Validates exact feedback pattern (exits `64` on invalid arguments).
- Respects `NSWorkspace.shared.accessibilityDisplayShouldReduceMotion`; when motion reduction is off, triggers `NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .default)` and exits `0`.

### 3.4 `system-qos`

Pure-CPU Apple Silicon telemetry probe dispatched on `DispatchQueue.global(qos: .utility)`:

- Usage: `orvlet-mac-kit system-qos`
- Emits one JSON line and exits `0`:
  - `ok`: `true`
  - `thermalState`: `"nominal" | "fair" | "serious" | "critical"`
  - `isLowPowerModeEnabled`: boolean
  - `physicalMemoryBytes`: unsigned integer (`ProcessInfo.processInfo.physicalMemory`)
  - `availableMemoryBytes`: unsigned integer (queries `os_proc_available_memory()` dynamically when available and non-zero, falling back to Mach `host_statistics64` `HOST_VM_INFO64` available pages on macOS CLI processes where `os_proc_available_memory` is unavailable or returns `0`)
  - `activeProcessorCount`: integer (`ProcessInfo.processInfo.activeProcessorCount`)
  - `qosClass`: `"utility"`

### 3.5 `--help` and `--version`

- `--help`, `-h`, `help`: prints deterministic English usage and subcommand listing to stdout and exits `0`.
- `--version`, `-v`, `version`: prints `orvlet-mac-kit <version>` to stdout and exits `0`.

## 4. Build Policy and Platform Floor (`build-mac-kit.mjs`)

- `packages/desktop/native/mac-kit/Package.swift` declares `platforms: [.macOS(.v15)]` with `#available(...)` guards wherever newer macOS APIs are referenced, passing macOS 15/26 static floor audits.
- `packages/desktop/scripts/build-mac-kit.mjs`:
  - Skips cleanly on non-macOS hosts or hosts without `/usr/bin/swift`.
  - Runs `swift build --package-path packages/desktop/native/mac-kit -c release --product orvlet-mac-kit -Xlinker -dead_strip`.
  - Stages the binary to `packages/desktop/resources/mac-kit/orvlet-mac-kit` (`0o755`) and strips local symbols via `strip -x`.
  - Inspects `otool -l` to assert `minos 15.0` and `otool -L` to assert Apple-only system library linkage (`/System/Library/...` and `/usr/lib/...`).
  - `packages/desktop/scripts/prepare-runtime-assets.mjs` runs `build-mac-kit.mjs` during normal runtime asset preparation alongside the existing `prepare:device-owner-auth`, `prepare:app-lock`, and `prepare:mac-desktop-integration` (`orvlet-haptics`) scripts without removing or breaking those fallback helpers.
- Compiled binaries and `.build/` trees are never committed to Git.

## 5. Desktop Main Bridges and Failure Semantics

### 5.1 App Lock Helper Resolution (`desktopAppLockAuthenticator.ts`)

- Resolution priority on macOS:
  1. Explicit `macKitHelperPath` (when provided) or sibling `../mac-kit/orvlet-mac-kit` when `helperPath` points at `app-lock/orvlet-app-lock` or `device-owner-auth/orvlet-device-owner-auth` (unless `macKitHelperPath: null` disables auto-discovery).
  2. Configured `helperPath` (`orvlet-mac-kit`, `orvlet-app-lock`, or `orvlet-device-owner-auth`).
  3. Optional `fallbackHelperPaths`.
  4. Electron's `systemPreferences.promptTouchID` fallback when no native helper is usable.
- Preserves existing `AppLockAvailability` return shape (`{ available, method, via }`), single in-flight prompt locking, `cancelGeneration` race protection, exit-status-0 enforcement, and stdin-EOF / SIGTERM cancellation semantics.

### 5.2 Quick Look Bridge (`macQuickLookBridge.ts`) & Renderer Thumbnail IPC

- Asynchronous-only (`node:fs/promises` + `execFile`); zero synchronous I/O.
- Extension allowlist (case-insensitive, checked on both input path and resolved `realpath`): `.docx`, `.doc`, `.xlsx`, `.xls`, `.pptx`, `.ppt`, `.pages`, `.numbers`, `.key`, `.pdf`.
- Fail-closed path validation: rejects relative paths, NUL bytes, `..` segments, missing or non-regular files, and any resolved `realpath` outside an optional `withinRoot` directory.
- Bounded dimensions (`64..2048`), bounded scale (`1..3`), bounded subprocess timeout (default `10_000` ms, clamped `500..30_000` ms), and bounded stdout buffer (`16 MiB`).
- Supports an injectable `executor` seam for deterministic pure-CPU testing.
- **IPC (`PlatformChannels.GetLocalQuickLookThumbnail`, `orvlet:get-local-quick-look-thumbnail`)**: Main delegates to `requestLocalQuickLookThumbnail`, bounding `maxEdgePx` to `64..512` (default `256`) and PNG output size to `<= 2 MiB`, returning `{ ok: true, dataUrl: "data:image/png;base64,...", width, height }` or an honest `{ ok: false, error }` fallback without throwing across IPC.
- **Preload and Renderer Platform Wiring**: `packages/desktop/src/preload/index.ts` and `packages/desktop/src/renderer/src/desktopPlatform.ts` expose `getLocalQuickLookThumbnail` alongside `onSpotlightOpenContent` (`PlatformChannels.SpotlightOpenContent`, validating and buffering early `SpotlightContinuationTarget` deliveries until the renderer subscribes).
- **Office Preview Surface (`MacosOfficeQuickLookSurface` / `PreviewPaneOfficeLegacyDocContent`)**: When `platform.getLocalQuickLookThumbnail` is present for a local absolute Office file path and resolves with a valid PNG data URL, renders the bounded thumbnail cleanly beneath the summary metadata with explicit `width`/`height` attributes and zero header/action layout jitter; any unavailable helper, rejection, or image error falls back silently to the existing summary card with **Open in macOS Quick Look** intact.

## 6. Verification Boundary

- Pure-CPU SwiftPM tests (`swift test` in `packages/desktop/native/mac-kit`) verify CLI dispatch, help/version output, `auth` protocol formatting and error classification without triggering interactive Touch ID sheets, `quicklook` fail-closed path/size rejection, `haptics` argument validation, and live `system-qos` JSON telemetry on macOS.
- Release build verification (`node packages/desktop/scripts/build-mac-kit.mjs`) verifies release compilation, dead-stripping, `strip -x`, `otool -l` `minos 15.0`, Apple-only `otool -L` linkage, and live `orvlet-mac-kit --help` and `orvlet-mac-kit system-qos` output.
- Pure-CPU TypeScript tests (`packages/desktop/test/mac-kit-bridge.test.ts` and `tests/app-lock-native-helper-row-1025.test.ts`) verify `orvlet-mac-kit` preference and fallback resolution, `macQuickLookBridge` allowlist/path-traversal/symlink-escape rejection, and JSON parsing.
- Interactive Touch ID sheets, live Electron app windows, and Apple Developer ID notarization remain outside this pure-CPU automated scope.
