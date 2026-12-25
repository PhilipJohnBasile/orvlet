/** Row 3194: a keyboard rule `script.<id>.run` asks the open project's Environment bar to run that action. */
const EVENT = "orvlet:run-project-action";

/** Returns true when a bar handled the request. */
export function requestRunProjectAction(actionId: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(EVENT, { detail: { actionId }, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addRunProjectActionListener(listener: (actionId: string) => boolean): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const actionId = ((event as CustomEvent<unknown>).detail as { actionId?: unknown } | null)?.actionId;
    if (typeof actionId !== "string" || event.defaultPrevented) return;
    if (listener(actionId)) event.preventDefault();
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
