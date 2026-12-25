// Opens the Automations view from outside the workspace shell (Settings → Automations). The
// request stays pending until a visible workspace shell takes it, because Settings covers the shell
// when the button is pressed.
const OPEN_AUTOMATIONS_EVENT = "orvlet:open-automations";
let pending = false;
let pendingCreate = false;

export function requestAutomationsOpen(options: { create?: boolean } = {}): void {
  pending = true;
  pendingCreate = options.create === true;
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_AUTOMATIONS_EVENT));
}

/** Returns true once per request. */
export function consumePendingAutomationsOpen(): boolean {
  const value = pending;
  pending = false;
  return value;
}

/** Creation intent survives navigation, then the form owner consumes it once. */
export function consumePendingAutomationCreate(): boolean {
  const value = pendingCreate;
  pendingCreate = false;
  return value;
}

export function addAutomationsOpenListener(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(OPEN_AUTOMATIONS_EVENT, listener);
  return () => window.removeEventListener(OPEN_AUTOMATIONS_EVENT, listener);
}
