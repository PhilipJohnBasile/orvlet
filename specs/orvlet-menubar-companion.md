# Orvlet Native macOS Menu Bar Companion

## Purpose

Extends `apps/orvlet-mac` with a lightweight, zero-GPU native macOS menu-bar companion architecture
shared between `OrvletMacCore` (library), `OrvletMenuBar` (standalone zero-GPU menu-bar binary),
and `OrvletMac` (main native macOS shell). All companion components isolate GPU inference into a
separate helper process so the menu-bar host stays under 16 MiB idle memory and links zero
Metal, WebKit, or Charts frameworks.

## Architecture and Single Ownership

- **Shared Swift 6 Core (`apps/orvlet-mac/Sources/OrvletMacCore/`):**
  1. `CompanionSecurityGuard.swift`: scrubs child environments (`AWS_*`, `*SECRET*`, `*TOKEN*`,
     `*KEY*`), pins BLAS/OpenMP single-thread variables (`OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`,
     `VECLIB_MAXIMUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`,
     `PYTHONDONTWRITEBYTECODE=1`), and sanitizes display text (redacting private/link-local IPs,
     personal home/volume paths, and non-ASCII dashes).
  2. `CompanionModels.swift`: immutable `Sendable` models for warm daemon states
     (`COLD`, `WARMING`, `WARM RESIDENT`), compute controls (`--auto-k` K=1/4/8, `--json-mode`
     RFC 8259, speculation `Off` / `AMTP` / `OctoTree-8`), `NativeTensorCapabilities`
     (`MTL4 Native Tensor Ready` via `mpp_metallib_ready` with `gpuProbed == false`), AMTP Trap #1
     `K*=0` backoff guard, and 34-IDE auto-wire status.
  3. `WarmDaemonManager.swift`: Swift 6 `actor OrvletWarmDaemonManager` managing a persistent
     `--daemon` helper over newline-delimited JSON-RPC stdin/stdout with serialized turns,
     scrubbed child environment, automatic crash recovery, transparent one-shot fallback, and
     live `COLD / WARMING / WARM RESIDENT` plus `lastTTFTMilliseconds` snapshots.
  4. `LoopbackSSEServer.swift`: `OrvletLoopbackSSEServer` bound strictly to `127.0.0.1` via
     `NWListener`, enforcing strict DNS-rebinding `Host` header validation (`127.0.0.1:<port>` or
     `localhost:<port>`), serving `/health`, `/v1/models`, and OpenAI-compatible
     `/v1/chat/completions` + `/v1/completions` with true `stream: true` SSE chunk framing and
     live request/token-rate telemetry.
  5. `ClipboardRewriteEngine.swift`: `Cmd+Shift+Opt+R` global clipboard rewrite engine with 4
     presets (`Polish & Concise`, `Fix Grammar`, `Code Explain & Refactor`, `Extract Strict JSON`),
     UTF-8 byte clamping, RFC 8259 strict JSON normalization, headless-environment hotkey guard,
     and zero-PII telemetry.
  6. `TwoNodeLinkProbe.swift`: pure POSIX `getifaddrs()` `bridge0` detector classifying
     `THUNDERBOLT 20 Gbps READY` / `LAN READY` / `SOLO NODE`, `OrvletTwoNodePairSnippet`
     generating PowerShell (Windows CUDA PC) and bash (Second Mac / Linux) pairing commands using
     `<SESSION_TOKEN>` with runtime-only bind host injection on clipboard copy, and
     `OrvletTwoNodeCoordinatorController` for 1-click Coordinator start/stop.
  7. `CompanionSelfTestRunner.swift`: built-in `--self-test` (14 checks covering all 12/12
     features) and `--idle-probe` CLI modes plus `otool -L` forbidden-framework auditor (`Metal`,
     `MetalKit`, `MetalPerformanceShaders`, `WebKit`, `Charts`) and bundle hygiene checks.
  8. `LongContextPreferences.swift`: `4K / 16K / 32K / 128K` YaRN + `Q8_0` KV switcher with exact
     `0.341 / 0.378 / 0.428 / 0.727 GiB` 0.45B memory math and persistent `UserDefaults` settings.
  9. `Bo8VerifiedBridge.swift`: Verified `Bo8` sub-600ms toggle (`Auto`/`Code`/`Math`/`JSON-Tool`/
     `IFEval`), `"Bo8 Verified (0.0% FPR)"` badge, and scrubbed single-thread BLAS/OMP planner.
  10. `TwoNodeLinkProbe.swift` (Multi-Node extension): `2..8` node Mac+PC+Linux Cluster
      switcher, 3-OS Copy Pair Command tabs (Windows CUDA PowerShell, Second Mac bash, Linux
      CUDA/ROCm bash with `DPKT1Z`), and live `/health` + `/cluster_plan` roster/quarantine parser.
  11. `HardwareDoctorController.swift`: 1-click pure-CPU Hardware Auto-Tuner & System Doctor with
      strict IP/MAC/hostname/path redaction.
  12. `BakeValMonitor.swift`: pure read-only local bake & 6-bucket (`Code`, `Math`, `Textbook`,
      `Swift 6`, `FIM`, `JSON`) dense validation monitor.
- **Standalone Ultra-Light Menu Bar Host (`apps/orvlet-mac/Sources/OrvletMenuBar/`):**
  Executable target `OrvletMenuBar` depending solely on `OrvletMacCore`, `AppKit`, and `SwiftUI`
  (zero `Metal`, zero `WebKit`, zero `Charts`). Exposes `--self-test`, `--idle-probe`, and a
  native `MenuBarExtra` popover displaying daemon state, Two-Node link status, clipboard rewrite
  presets, compute/speculation toggles, and Metal 4 native tensor capability badges.
- **Main Shell Integration (`apps/orvlet-mac/Sources/OrvletMac/OrvletMacApp.swift`):**
  Surfaces Two-Node link status and warm companion status cleanly in `WorkbenchStatusItemController`.

## Failure Semantics

- Missing helper executable or incompatible `--daemon` protocol falls back transparently to
  one-shot execution or reports `HELPER OFFLINE` without crashing the menu bar host.
- Non-loopback or mismatched `Host` headers are rejected with HTTP 403 (`Forbidden`).
- Invalid JSON output in `Extract Strict JSON` mode leaves the user's clipboard untouched.
- No private or link-local IP addresses are persisted to disk or printed in preview snippets; live
  bind hosts are injected only at runtime copy time.

## Verification

- `swift test --package-path apps/orvlet-mac` (pure CPU, zero GPU/Metal)
- `swift build --package-path apps/orvlet-mac --product OrvletMenuBar`
- `apps/orvlet-mac/.build/debug/OrvletMenuBar --self-test`
- `apps/orvlet-mac/.build/debug/OrvletMenuBar --idle-probe`
- `otool -L apps/orvlet-mac/.build/debug/OrvletMenuBar` confirming zero Metal, WebKit, or Charts linkage
