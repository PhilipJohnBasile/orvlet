/**
 * Window-level dispatch of the dictation shortcuts (specs/voice-input.md). Every mounted dictation
 * target (a composer, the Quick Entry field) registers a controller; the toggle and push-to-talk
 * shortcuts go to the controller that holds focus, else the one focused last. The listener watches
 * keydown and keyup, because push-to-talk stops on release, and consumes Escape while a session is
 * active so it cancels dictation instead of stopping the task or closing Quick Entry.
 */
import { isShortcutRecordingActive, matchesShortcutBinding } from "@/shortcuts/bindings.js";
import { isDictationActive, type DictationPhase } from "@/lib/dictationState.js";

export interface DictationShortcutController {
  element(): HTMLElement | null;
  phase(): DictationPhase;
  begin(pushToTalk: boolean): void;
  stop(): void;
  cancel(): void;
}

export interface DictationBindings {
  toggle: readonly string[];
  pushToTalk: readonly string[];
}

export type DictationKeyAction = "toggle" | "pushToTalk" | "cancel" | null;

/** Pure key decision for one keydown, unit tested. */
export function resolveDictationKeyAction(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "repeat" | "isComposing">,
  bindings: DictationBindings,
  activePhase: DictationPhase | null,
): DictationKeyAction {
  if (
    event.key === "Escape" &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    activePhase !== null &&
    isDictationActive(activePhase)
  ) {
    return "cancel";
  }
  // Repeats are matched with repeat cleared so they are consumed, not typed, while a key is held.
  // Copied field by field: a DOM KeyboardEvent's fields are prototype getters that a spread drops.
  const probe = {
    key: event.key,
    code: event.code,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    isComposing: event.isComposing,
    repeat: false,
  };
  if (bindings.toggle.some((binding) => matchesShortcutBinding(probe, binding))) return "toggle";
  if (bindings.pushToTalk.some((binding) => matchesShortcutBinding(probe, binding))) return "pushToTalk";
  return null;
}

interface Registration {
  controller: DictationShortcutController;
  focusedAt: number;
}

const registrations = new Set<Registration>();
let bindings: DictationBindings = { toggle: [], pushToTalk: [] };
let heldPushToTalk: DictationShortcutController | null = null;
let listening = false;

function isVisible(element: HTMLElement | null): boolean {
  return element !== null && element.isConnected && element.getClientRects().length > 0;
}

function activeController(): DictationShortcutController | null {
  for (const registration of registrations) {
    if (isDictationActive(registration.controller.phase())) return registration.controller;
  }
  return null;
}

function targetController(): DictationShortcutController | null {
  const focused = document.activeElement;
  let best: Registration | null = null;
  for (const registration of registrations) {
    const element = registration.controller.element();
    if (!isVisible(element)) continue;
    if (focused && element?.contains(focused)) return registration.controller;
    if (!best || registration.focusedAt > best.focusedAt) best = registration;
  }
  return best?.controller ?? null;
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.isComposing || isShortcutRecordingActive()) return;
  const active = activeController();
  const action = resolveDictationKeyAction(event, bindings, active?.phase() ?? null);
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat && action !== "cancel") return;
  if (action === "cancel") {
    active?.cancel();
    return;
  }
  if (action === "toggle") {
    const controller = active ?? targetController();
    if (!controller) return;
    if (isDictationActive(controller.phase())) controller.stop();
    else controller.begin(false);
    return;
  }
  const controller = active ?? targetController();
  if (!controller || isDictationActive(controller.phase())) return;
  heldPushToTalk = controller;
  controller.begin(true);
}

function releasePushToTalk(): void {
  const controller = heldPushToTalk;
  heldPushToTalk = null;
  controller?.stop();
}

function handleKeyUp(): void {
  // Only the keys of the held combination can be released while it is held. On macOS no keyup
  // arrives for a key released while Command is down, so releasing Command ends it too.
  if (heldPushToTalk) releasePushToTalk();
}

function handleFocusIn(event: FocusEvent): void {
  for (const registration of registrations) {
    const element = registration.controller.element();
    if (element && event.target instanceof Node && element.contains(event.target)) {
      registration.focusedAt = Date.now();
    }
  }
}

function ensureListening(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("keydown", handleKeyDown, true);
  window.addEventListener("keyup", handleKeyUp, true);
  window.addEventListener("blur", releasePushToTalk);
  window.addEventListener("focusin", handleFocusIn, true);
}

function stopListening(): void {
  if (!listening) return;
  listening = false;
  window.removeEventListener("keydown", handleKeyDown, true);
  window.removeEventListener("keyup", handleKeyUp, true);
  window.removeEventListener("blur", releasePushToTalk);
  window.removeEventListener("focusin", handleFocusIn, true);
}

/** The effective bindings of this window (from settings, or from Main for Quick Entry). */
export function setDictationBindings(next: DictationBindings): void {
  bindings = next;
}

export function registerDictationController(controller: DictationShortcutController): () => void {
  const registration: Registration = { controller, focusedAt: 0 };
  registrations.add(registration);
  ensureListening();
  return () => {
    registrations.delete(registration);
    if (heldPushToTalk === controller) heldPushToTalk = null;
    if (registrations.size === 0) stopListening();
  };
}
