/**
 * Opens the terminal tab of an agent launch the Local Host prepared (specs/agent-launchers.md).
 * Settings asks; the workspace shell owns the side pane. A window event keeps the two apart.
 */
export interface AgentLaunchTerminalRequest {
  launchId: string;
  title: string;
  cwd: string;
}

const AGENT_LAUNCH_TERMINAL_EVENT = "orvlet:agent-launch-terminal";

/** Returns false when no workspace shell handled the request. */
export function requestAgentLaunchTerminal(request: AgentLaunchTerminalRequest): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(AGENT_LAUNCH_TERMINAL_EVENT, { detail: request, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

export function addAgentLaunchTerminalListener(listener: (request: AgentLaunchTerminalRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<AgentLaunchTerminalRequest> | null;
    if (
      !detail ||
      typeof detail.launchId !== "string" ||
      typeof detail.title !== "string" ||
      typeof detail.cwd !== "string" ||
      event.defaultPrevented
    ) {
      return;
    }
    event.preventDefault();
    listener(detail as AgentLaunchTerminalRequest);
  };
  window.addEventListener(AGENT_LAUNCH_TERMINAL_EVENT, handler);
  return () => window.removeEventListener(AGENT_LAUNCH_TERMINAL_EVENT, handler);
}
