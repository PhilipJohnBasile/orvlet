---
id: macos-electron-runtime-optimization
type: module-design
status: active
title: macOS Electron Main Runtime Optimization & @lmstudio/sdk Removal
references: [standalone-desktop, browser-memory, companion-pet-overlay, managed-engine-installs-row-1631, scheduled-tasks]
tags: [macos, electron, chromium, app-nap, uma, companion-pet, llmster]
---

# macOS Electron Main Runtime Optimization & @lmstudio/sdk Removal

## 1. Goal and Scope

Reduce Electron Main and Chromium renderer overhead on Apple Silicon macOS (`darwin-arm64`) while preserving all security, isolation, and local-first invariants:

1. **Apple Silicon Chromium runtime flags & V8 code caching** (`macosChromiumRuntimeFlags.ts`, `desktopWindowChrome.ts`, `index.ts`):
   - Enable `--enable-features=SkiaGraphite` on `darwin`/`arm64` when hardware acceleration is enabled.
   - Disable unused Chromium background networking/telemetry (`disable-background-networking`, `disable-component-update`, `disable-domain-reliability`, `disable-breakpad`) and merge `MediaRouter,DialMediaRouteProvider,AutofillServerCommunication` into `disable-features` before `app.whenReady()`.
   - Enable `v8CacheOptions: "bypassHeatCheck"` on main `BrowserWindow` `webPreferences` for faster warm renderer startup.
2. **macOS App Nap hygiene & idle WebContents UMA reclaim** (`macosChromiumRuntimeFlags.ts`, `index.ts`, `browserMemory/idleWebContentsReclaim.ts`, `browserMemory/browserMemoryMain.ts`):
   - Gate `powerSaveBlocker("prevent-app-suspension")` through `shouldHoldAppSuspensionBlocker(...)` so Main strictly releases app-suspension prevention when idle, allowing macOS App Nap to suspend idle processes.
   - Add a single-owner idle background `<webview>` freeze and memory-pressure discard scheduler (`idleWebContentsReclaim.ts`) wired into `browserMemoryMain.ts` so Chromium releases Unified Memory (UMA) back to local workloads while never freezing or discarding focused, audible, recording, or active-agent tabs and unfreezing immediately on focus.
3. **Retire extra Companion Pet overlay window** (`companionPetOverlay.ts`):
   - Convert `createCompanionPetOverlay` into a zero-window, zero-RAM no-op overlay controller that preserves its exported functions/types, state aggregation (`report`, `windowClosed`, `state`, `onSummaryChange`), and quick-chat/activation handlers without ever opening a transparent `BrowserWindow`.
4. **Eliminate `@lmstudio/sdk` dependency** (`managedEngines/managedLlmsterRuntime.ts`):
   - Replace `LMStudioClient` from `@lmstudio/sdk` with a lightweight native Node `fetch` + `ws` loopback client (`createLoopbackLlmsterClient`) speaking LM Studio's exact loopback WebSocket RPC/channel protocol, retaining the `clientFor` test seam and every `sandbox-exec`, `lsof` PID/loopback ownership check, `realpath` check, `http-server.json` size cap, and timeout deadline.

## 2. Ownership and Boundaries

- **Single owners**:
  - `macosChromiumRuntimeFlags.ts` owns pure Chromium switch resolution (`resolveMacOsChromiumRuntimeSwitches`), early switch application (`applyMacOsChromiumRuntimeFlags`), and the App Nap suspension predicate (`shouldHoldAppSuspensionBlocker`).
  - `packages/desktop/src/main/index.ts` owns the single `powerSaveBlockerId` and invokes `reconcileKeepAwakeBlocker()` when settings, running task counts, scheduled run activity, remote control listening, active training, or active recordings change.
  - `packages/desktop/src/main/browserMemory/idleWebContentsReclaim.ts` owns per-guest idle timers, freeze/discard state, and focus unfreezing for observed `<webview>` guests.
  - `packages/desktop/src/main/companionPetOverlay.ts` owns the retired overlay controller state (`reports`, `settings`, `summary`) with `isOverlay()` always returning `false` and zero `BrowserWindow` creation.
  - `packages/desktop/src/main/managedEngines/managedLlmsterRuntime.ts` owns the `ws://127.0.0.1:<port>` loopback client and `waitForLlmsterReady` verification without importing `@lmstudio/sdk`.
- **Security and isolation invariants**:
  - `BrowserWindow` security options (`contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `nodeIntegration: false`) remain unchanged.
  - `createLoopbackLlmsterClient` strictly requires `ws://127.0.0.1:<port>` and never connects to non-loopback hosts; `ownsLlmsterListener`, `realpath`, `http-server.json` 8192-byte limit, and `sandbox-exec` profiles remain unchanged.
  - `idleWebContentsReclaim.ts` never injects scripts into guest pages and never freezes or discards focused, audible, recording/captured, or active-agent tabs.

## 3. Verification

- `packages/desktop/test/macos-runtime-optimization.test.ts` covers Chromium switch resolution, App Nap `shouldHoldAppSuspensionBlocker` transitions, `v8CacheOptions`, `idleWebContentsReclaim` freeze/unfreeze/discard/protection rules, zero-window `companionPetOverlay`, and real loopback WebSocket protocol tests for `createLoopbackLlmsterClient`.
- Existing suites (`tests/managed-llmster-lifecycle.row3249.test.ts`, `tests/companion-pet.test.ts`, `tests/companion-pet-quick-chat.test.ts`, `tests/browser-memory-row1519.test.ts`, `tests/standalone-startup.test.ts`, `tests/desktop-background-acceptance.test.ts`, `packages/desktop/test/desktopCrashParallelShutdownAndBrowser.row3318.test.ts`) verify compatibility.
