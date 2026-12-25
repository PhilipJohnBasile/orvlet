/**
 * "Open in terminal" requests (specs/terminal-handoff.md). Task menus ask; the shell's
 * TerminalHandoffHost owns the Host call and the terminal tab. A window event keeps callers free
 * of any reference to the host.
 */
export interface TerminalHandoffRequestTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface TerminalHandoffRequest {
  taskId: string;
  title?: string;
  target: TerminalHandoffRequestTarget;
}

const TERMINAL_HANDOFF_EVENT = "orvlet:terminal-handoff-request";

/** Returns false when no host handled the request. */
export function requestTerminalHandoff(request: TerminalHandoffRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(TERMINAL_HANDOFF_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addTerminalHandoffRequestListener(listener: (request: TerminalHandoffRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<TerminalHandoffRequest> | null;
    if (!detail || typeof detail.taskId !== "string" || typeof detail.target?.workspacePath !== "string") return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    listener(detail as TerminalHandoffRequest);
  };
  window.addEventListener(TERMINAL_HANDOFF_EVENT, handler);
  return () => window.removeEventListener(TERMINAL_HANDOFF_EVENT, handler);
}

/** The key the Host uses for a task: `workspaceIdentity?.trim() || workspacePath`. */
export function terminalHandoffKey(target: TerminalHandoffRequestTarget, taskId: string): string {
  return `${target.workspaceIdentity?.trim() || target.workspacePath}\u0000${taskId}`;
}
