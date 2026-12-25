// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Confirmed quit chord (specs/desktop-quit-chord.md): Command+Q quits only when it is held for 1.2 seconds or
// pressed twice within 0.5 seconds; choosing Quit from the menu quits at once. Electron-free: the clock and
// timers are injected so the rule is testable.
export const QUIT_CHORD_HOLD_MS = 1_200;
export const QUIT_CHORD_DOUBLE_PRESS_MS = 500;

export interface QuitChordDeps {
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** The chord was completed: quit the app. */
  onQuit: () => void;
  /** A first press that did not quit: tell the user how to quit. */
  onHint: () => void;
}

export interface QuitChord {
  /** `autoRepeat` is true for the repeated key-down events of a held key. */
  keyDown(autoRepeat: boolean): void;
  keyUp(): void;
}

export function createQuitChord(deps: QuitChordDeps): QuitChord {
  let holdTimer: unknown = null;
  let lastPressAt: number | null = null;
  let down = false;
  const clearHold = () => {
    if (holdTimer !== null) deps.clearTimer(holdTimer);
    holdTimer = null;
  };
  return {
    keyDown(autoRepeat) {
      if (autoRepeat && down) return;
      down = true;
      const now = deps.now();
      if (lastPressAt !== null && now - lastPressAt <= QUIT_CHORD_DOUBLE_PRESS_MS) {
        clearHold();
        lastPressAt = null;
        deps.onQuit();
        return;
      }
      lastPressAt = now;
      clearHold();
      holdTimer = deps.setTimer(() => {
        holdTimer = null;
        if (down) {
          lastPressAt = null;
          deps.onQuit();
        }
      }, QUIT_CHORD_HOLD_MS);
      deps.onHint();
    },
    keyUp() {
      down = false;
      clearHold();
    },
  };
}
