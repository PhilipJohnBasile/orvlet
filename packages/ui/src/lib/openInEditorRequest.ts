// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// "Open in editor" for the command palette (specs/clean-pro-ui.md, census phase 2c): the header's Open in button owns
// the selected editor, so the palette asks it to act instead of duplicating editor selection.
type Listener = () => void;
const listeners = new Set<Listener>();

/** Registers the header button as the handler; returns the disposer. */
export function addOpenInEditorListener(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Asks the mounted header button to open the workspace in its selected editor; false when none is mounted. */
export function requestOpenInEditor(): boolean {
  if (listeners.size === 0) return false;
  for (const listener of [...listeners]) listener();
  return true;
}
