/**
 * Tells the user's own keyboard, IME and paste input apart from everything else xterm emits as
 * data (specs/terminal-workbench.md, "Split grid and broadcast input"): text Orvlet inserts
 * (`term.input`) and xterm's automatic replies (cursor reports, device attributes, focus and
 * mouse reports) are never broadcast.
 *
 * - xterm emits keyboard data synchronously while it handles the DOM event, so data counts as the
 *   user's until the next task after such an event on the terminal.
 * - xterm 5.5 commits IME and dead-key text from a `setTimeout(0)` after `compositionend`, so the
 *   window stays open one task longer after a composition.
 * - Explicit pastes (⌘V, the context menu) read the clipboard asynchronously; they run their
 *   `term.paste` inside `runAsUser`.
 */

const USER_INPUT_EVENTS = ["keydown", "keypress", "beforeinput", "input", "compositionend", "paste", "drop"] as const;

export interface UserInputGate {
  /** True while the current data comes from the user's keyboard, IME or paste. */
  isUserInput(): boolean;
  /** Runs `emit` (for example `term.paste(text)`) with its data counted as the user's. */
  runAsUser(emit: () => void): void;
  dispose(): void;
}

export function createUserInputGate(element: HTMLElement): UserInputGate {
  let open = false;
  let explicit = 0;
  let generation = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (callback: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, 0);
    timers.add(timer);
  };
  const onEvent = (event: Event) => {
    open = true;
    const current = ++generation;
    const close = () => {
      if (generation === current) open = false;
    };
    // Registered before xterm's own handlers run (capture phase), so a composition's commit timer
    // is queued after this one: wait one more task for it.
    if (event.type === "compositionend") later(() => later(close));
    else later(close);
  };
  for (const type of USER_INPUT_EVENTS) element.addEventListener(type, onEvent, { capture: true });
  return {
    isUserInput: () => open || explicit > 0,
    runAsUser: (emit) => {
      explicit += 1;
      try {
        emit();
      } finally {
        explicit -= 1;
      }
    },
    dispose: () => {
      for (const type of USER_INPUT_EVENTS) element.removeEventListener(type, onEvent, { capture: true });
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
