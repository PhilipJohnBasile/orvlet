# Bounded Technical Evaluation: `libghostty-vt` WASM vs `@xterm/xterm` 5.5.0

**Date:** 2026-11-21
**Scope:** Wave 3B (`WS-3B`) architectural decision record for Orvlet's integrated terminal renderer.
**Reference baseline:**
- Orvlet current stack: `@xterm/xterm` `5.5.0`, `@xterm/addon-fit` `0.10.0`, `@xterm/addon-search` `0.15.0`, `@xterm/addon-clipboard` `0.2.0`, `@xterm/headless` `5.5.0` (zero new npm dependencies added in this wave).
- T3 Code MIT reference inspected at commit `b662d9b1ee`: `docs/internals/terminal-runtime.md`, `apps/web/src/terminal/ghostty/{runtime,core,renderer,surface,keyCodes}.ts`, `native/libghostty-vt/VERSION` (Ghostty pin `3ff6d08fad56f2d6b81420a27bdc56ee707b453e`).

## Executive Recommendation

**Keep `@xterm/xterm` 5.5.0 as Orvlet's production terminal core for now.** Do **not** migrate to `libghostty-vt` WASM in Wave 3B.

Instead:
1. Capture the highest-ROI runtime improvements immediately with zero renderer churn: **2 ms server-side PTY output coalescing** (`ptyOutputCoalescer.ts`), **configurable interactive shell selection**, and **configurable close confirmation**.
2. Keep Orvlet's terminal renderer behind a clean, narrow **`TerminalSurfaceAdapter` seam** (defined below) before attempting any future renderer replacement or `@xterm/addon-webgl` experiment.
3. Revisit `libghostty-vt` WASM only after (a) Orvlet extracts direct `XTerm` coupling out of `TerminalSession.tsx` into the seam, and (b) benchmarks show xterm's DOM/WebGL renderer is a measurable bottleneck after 2 ms PTY coalescing.

---

## Side-by-Side Comparison (Measured & Verified)

| Dimension | Orvlet `@xterm/xterm` 5.5.0 (Current) | T3 Code `libghostty-vt` WASM (`b662d9b1ee`) | Engineering Impact for Orvlet |
| --- | --- | --- | --- |
| **Bundle / Asset Footprint** | Uncompressed renderer assets: `xterm.js` **283 KB** + `xterm.css` **5.4 KB** + `addon-fit` **1.5 KB** + `addon-search` **12 KB** + `addon-clipboard` **6.2 KB** = **~308 KB** total (plus `xterm-headless.js` **139 KB** on Host for Herd virtual screen). | `ghostty-vt.wasm` **645 KB** (Zig 0.15.2 `ReleaseSmall`, stripped) + `ghostty-write-pty.wasm` **112 B** trampoline + **~4,679 LOC** custom TS runtime/surface/renderer (`surface.ts` 2,313 L, `core.ts` 1,422 L, `renderer.ts` 425 L, `keyCodes.ts` 273 L, `runtime.ts` 246 L; + 2,168 LOC tests) + optional **1.1 MB** `SymbolsNerdFontMono-Regular.woff2`. | Switching adds ~337 KB of WASM binary plus ~4.7 KLOC of custom terminal surface/ABI code to maintain in-tree (and Zig toolchain reproducibility). |
| **Memory Architecture & Scrollback** | JS heap ring buffers per `XTerm` instance; bounded by `ScrollbackBudget` (`scrollbackBudget.ts`: 5,000 lines / 8 MiB UTF-8 measured via public buffer API and parse barriers). | Single shared `WebAssembly.Instance` per browser tab (`GhosttyRuntime`), per-terminal Zig handles (`MAX_SCROLLBACK_BYTES = 10_000_000` bytes). Requires explicit manual `alloc`/`free` and `memoryView` refresh on linear-memory growth. | `libghostty-vt` avoids JS GC pressure during sustained floods, but WebAssembly linear memory cannot easily shrink back to the OS once grown by a bursty tab unless the singleton instance is recycled. |
| **Rendering Pipeline** | xterm DOM renderer (currently neither `@xterm/addon-webgl` nor `@xterm/addon-canvas` is loaded in `TerminalSession.tsx`). Relies on DOM nodes + xterm's built-in `IDecoration` / `IMarker` layers. | Custom `CanvasRenderingContext2D` (`alpha: false`, dirty-row incremental repaints, batched style runs, centered wide glyphs, custom polygon fills for Powerline separators, DEC mode 2026 synchronized output handling). | Canvas 2D with dirty-row tracking + DEC 2026 beats DOM rendering on rapid full-screen TUI redraws (e.g., `htop`, coding-agent TUIs, `yes`). Note that `@xterm/addon-webgl` (or Canvas) can close much of this gap inside xterm at a fraction of the migration cost. |
| **VT Parsing & Replay Safety** | Mature xterm.js VT parser with custom OSC/CSI parser hooks (`term.parser.registerOscHandler`, `registerCsiHandler`). `TerminalSession.tsx` currently relies on `term.parser` for agent notifications (`terminalAgentNotifications.ts`), program status (`terminalProgramStatus.ts`), OSC 133 blocks (`terminalBlockTracker.ts`), and Kitty graphics (`kittyGraphicsOverlay.ts`). | Official Ghostty Zig VT state machine compiled to `wasm32-freestanding`. Detaches PTY reply trampoline (`ghostty-write-pty.wasm`) during `resetAndWrite` scrollback replay so historical DA/DSR queries never emit junk into the live prompt. Full Kitty keyboard protocol encoding (`ghostty_key_encoder_encode`). | `libghostty-vt` has superior modern VT fidelity (DEC 2026, Kitty keyboard, grapheme clusters), but its C ABI does not expose xterm's arbitrary JS `IParser` hook ecosystem, so Orvlet's OSC 133 blocks, Kitty graphics, and agent status parsers would need a parallel stream tap or custom C ABI hooks. |
| **IME & International Input** | Uses xterm's built-in hidden `<textarea>` + Orvlet's `terminalImeChords.ts` (maps Ctrl+C, Ctrl+D, Escape via physical `event.code` during `isComposing` / `keyCode === 229`). | Custom hidden `<textarea>` in `surface.ts` with explicit `compositionstart`/`compositionend` tracking, Safari `keyCode === 229` handling, and post-composition duplicate-input suppression timer. | Comparable CJK IME complexity; owning `surface.ts` shifts all browser/Electron/Safari IME edge cases directly onto Orvlet's maintainers. |
| **Accessibility (a11y)** | xterm provides built-in `screenReaderMode` (live ARIA tree synchronized to rows), native `minimumContrastRatio` enforcement (used by Orvlet's `terminalContrast.ts` for WCAG floors in standard & increased-contrast themes), and DOM selection/focus hooks. | `canvas` has `aria-hidden="true"`, hidden `<textarea aria-label="Terminal input">`, and custom ARIA scrollbar (`aria-valuemin`/`max`/`now`). No screen-reader row virtualization or automatic minimum contrast clamping in `renderer.ts`. | Orvlet's WCAG contrast floor (`specs/terminal-contrast.md`) and screen-reader readiness would regress unless reimplemented on top of `renderer.ts` + a separate ARIA row mirror. |
| **CSP & Sandbox Compatibility** | Pure JS; no special CSP directives required. | Renderer CSP in Orvlet (`specs/standalone-desktop.md`) already allows `script-src 'self' 'wasm-unsafe-eval'`, so loading local `.wasm` works without relaxing CSP. | Neutral: CSP already supports WASM, though `fetch()` against packaged desktop assets must respect Electron's packaged protocol/origin rules. |
| **Build & Supply-Chain Cost** | Standard pnpm/npm dependency; zero native build step for renderer; Apache/MIT notices already tracked. | Requires pinned Zig `0.15.2`, cloning `ghostty-org/ghostty` at `VERSION`, reproducible `wasm32-freestanding` builds (`build-libghostty-wasm.sh`), ABI layout JSON drift tests (`runtimeAbi.test.ts`), and `THIRD-PARTY-NOTICES.md` updates. | Non-trivial maintenance overhead relative to Orvlet's current build pipeline, which currently ships no Zig toolchain. |

---

## Orvlet-Specific Coupling Audit

Direct `@xterm/xterm` APIs are currently referenced across **18 files** in `packages/ui/src/terminal/` and **1 file** in `packages/services/src/herd/adapters/virtualScreen.ts`:

1. **DOM stashing across workspaces** (`sidePaneTerminalSessionRegistry.ts`): physically moves `hostEl` containing `.xterm` between a hidden stash `<div>` and the visible pane without disposing the terminal.
2. **OSC 133 Command Blocks & Gutter Decorations** (`terminalBlockTracker.ts`, `terminalBlockDecorations.ts`): depends directly on `term.registerMarker()` and `term.registerDecoration()` (`allowProposedApi: true`).
3. **Kitty Graphics Protocol Overlay** (`kitty/kittyGraphicsOverlay.ts`): anchors floating image overlays to scrollback lines using xterm `IMarker` instances.
4. **In-terminal Search with Match Highlights** (`TerminalSearchBar.tsx`, `terminalSearch.ts`): uses `@xterm/addon-search` decorations and highlight limits.
5. **Parser Hooks** (`terminalAgentNotifications.ts`, `terminalProgramStatus.ts`): registers OSC/CSI callbacks on `term.parser`.
6. **Predictive Local Echo & Scrollback Budget** (`predictiveEcho.ts`, `scrollbackBudget.ts`, `terminalOutputRegistry.ts`, `terminalInstanceRegistry.ts`): reads `term.buffer.active`, `term.buffer.normal`, `term.modes.bracketedPasteMode`, and `term.write("", callback)` parse barriers.
7. **Offline Recording Export & Herd Virtual Screen** (`terminalRecordingRender.ts`, `packages/services/src/herd/adapters/virtualScreen.ts`): renders terminal snapshots headless using `@xterm/xterm` / `@xterm/headless`.

Replacing `@xterm/xterm` directly without an adapter seam would force a synchronized rewrite of all 7 subsystems at once.

---

## Recommended Migration Seam (`TerminalSurfaceAdapter`)

Before evaluating a future `libghostty-vt` WASM backend (or piloting `@xterm/addon-webgl`), introduce an internal renderer-adapter interface inside `packages/ui/src/terminal/surfaceAdapter.ts` so `TerminalSession.tsx`, `TerminalInstanceEntry`, and workbench features depend on stable capabilities instead of raw `XTerm` internals:

```ts
export interface TerminalSurfaceDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalSurfaceTheme {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly cursorAccent?: string;
  readonly selectionBackground?: string;
  readonly palette: readonly string[]; // 16 ANSI colors
}

export interface TerminalSurfaceAdapter {
  /** Mount into a host container; must support reparenting for side-pane stashing. */
  mount(container: HTMLElement): void;
  /** Feed PTY output; optional callback fires once the chunk has been parsed into the buffer. */
  write(data: string, onParsed?: () => void): void;
  /** Clear and replay scrollback with PTY device-query replies detached. */
  resetAndReplay(scrollback: string): void;
  /** Send user-originated input (keyboard, paste, IME chords) to the terminal pipeline. */
  input(data: string, wasUserInput: boolean): void;
  /** Fit grid to container geometry and return resulting cols/rows. */
  fit(): TerminalSurfaceDimensions;
  resize(cols: number, rows: number): void;
  focus(): void;
  setTheme(theme: TerminalSurfaceTheme, minimumContrastRatio: number): void;
  setFont(fontFamily: string, fontSize: number): void;

  /** Read-only screen & selection queries for workbench, search, and chat integration. */
  readonly cols: number;
  readonly rows: number;
  readonly isBracketedPasteActive: boolean;
  hasSelection(): boolean;
  getSelection(): string;
  readScreenTail(maxLines: number): string[];

  /** Subscriptions */
  onUserData(listener: (data: string) => void): () => void;
  onResize(listener: (size: TerminalSurfaceDimensions) => void): () => void;
  onTitleChange(listener: (title: string) => void): () => void;

  /** Optional capability surfaces (gracefully degraded if a backend lacks native support). */
  readonly search?: {
    findNext(query: string, options?: { caseSensitive?: boolean; regex?: boolean }): boolean;
    findPrevious(query: string, options?: { caseSensitive?: boolean; regex?: boolean }): boolean;
    clear(): void;
  };

  dispose(): void;
}
```

### Staged Roadmap (Deferred Beyond Wave 3B)

1. **Wave 3B (Now):** Ship 2 ms server-side PTY output coalescing (`ptyOutputCoalescer.ts`) to cut IPC/frame churn during bursts, plus configurable interactive shell and close confirmation. Keep `@xterm/xterm` 5.5.0 untouched.
2. **Stage 1 (Seam Extraction):** Wrap `@xterm/xterm` behind `XTermSurfaceAdapter` implementing `TerminalSurfaceAdapter`; decouple OSC 133 / agent notification / Kitty parsing into a pure stream tap so those features do not require `term.parser`.
3. **Stage 2 (Low-Risk Renderer Benchmark):** Benchmark Orvlet's xterm DOM renderer vs `@xterm/addon-webgl` (with automatic DOM fallback on WebGL context loss) on `yes`, `cat`, and TUI redraw traces.
4. **Stage 3 (Conditional `libghostty-vt` Pilot):** Only if Stage 2 benchmarks or VT fidelity requirements (DEC 2026 synchronized output, Kitty keyboard protocol, zero-GC high-throughput scrollback) justify the ~645 KB WASM + Zig build maintenance cost, implement `GhosttySurfaceAdapter` behind an experimental setting while preserving `XTermSurfaceAdapter` as fallback.
