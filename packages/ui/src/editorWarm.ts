// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hover-warm and idle preload of the file editor code (specs/editor-warm.md). The editor (CodeMirror,
// its grammars and the Tree-sitter worker) is a lazy chunk; resting the pointer on a file row, or
// focusing it, loads that chunk early so the first open is instant, and the shell preload waits for
// the file tree's first listing so it never competes with the tree's first paint.

export const EDITOR_HOVER_WARM_DELAY_MS = 150;

let editorModule: Promise<typeof import("@/file-editor/FileEditor.js")> | null = null;

/** The editor chunk, imported once. PreviewPane's lazy import uses this same promise. */
export function loadFileEditorModule(): Promise<typeof import("@/file-editor/FileEditor.js")> {
  editorModule ??= import("@/file-editor/FileEditor.js").catch((error: unknown) => {
    editorModule = null;
    throw error;
  });
  return editorModule;
}

/** Starts loading the editor chunk; failures are swallowed (the real open reports them). */
export function warmEditor(): void {
  void loadFileEditorModule().catch(() => undefined);
}

export interface HoverWarm {
  enter(): void;
  leave(): void;
  focus(): void;
}

/** Pointer rest for `delayMs` calls `warm` once; leaving earlier cancels; focus warms immediately. */
export function createHoverWarm(
  warm: () => void,
  delayMs = EDITOR_HOVER_WARM_DELAY_MS,
  timers: { set: (callback: () => void, ms: number) => unknown; clear: (handle: unknown) => void } = {
    set: (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): HoverWarm {
  let handle: unknown = null;
  const cancel = () => {
    if (handle !== null) timers.clear(handle);
    handle = null;
  };
  return {
    enter() {
      cancel();
      handle = timers.set(() => {
        handle = null;
        warm();
      }, delayMs);
    },
    leave: cancel,
    focus() {
      cancel();
      warm();
    },
  };
}

/** Preloads the editor in idle time, only after the tree's first listing finished. Returns a canceller. */
export function scheduleShellPreload(
  firstListingDone: boolean,
  warm: () => void = warmEditor,
  idle: (callback: () => void) => () => void = defaultIdle,
): () => void {
  if (!firstListingDone) return () => undefined;
  return idle(warm);
}

function defaultIdle(callback: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(callback, { timeout: 4000 });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(callback, 1000);
  return () => clearTimeout(handle);
}
