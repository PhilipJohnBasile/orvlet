// Hibernated coding-agent panes (specs/terminal-agent-hibernation.md, row 2389). A pane is stopped
// after its agent's own session id and scrollback have been captured; waking starts the agent with
// its resume arguments in the same folder, so its conversation continues. Pure shapes shared by the
// Local Host (capture/prepare) and the renderer (keep and wake).
export interface HibernatedAgentPane {
  id: string;
  workspaceKey: string;
  cwd: string;
  /** The launcher target id, for example `claude-code` or `codex`. */
  agentId: string;
  label: string;
  /** The agent's own resumable session id. */
  sessionId: string;
  /** Last output before hibernation, shown above the resumed agent. */
  scrollback: string;
  hibernatedAt: number;
}

export interface AgentHibernationResult {
  ok: true;
  pane: HibernatedAgentPane;
}
export interface AgentHibernationFailure {
  ok: false;
  message: string;
}
export type AgentHibernationOutcome = AgentHibernationResult | AgentHibernationFailure;

export interface PreparedAgentWake {
  launchId: string;
  title: string;
}

export interface AgentWakeResult {
  ok: true;
  /** The terminal that now runs the resumed agent. */
  terminalId: string;
  pane: HibernatedAgentPane;
}
export interface AgentWakeFailure {
  ok: false;
  message: string;
}
export type AgentWakeOutcome = AgentWakeResult | AgentWakeFailure;

/** Agents whose conversation survives hibernation: the resume adapters in agent-pane-restore.ts. */
export function hibernatableAgentId(foregroundName: string | null | undefined): string | null {
  const base = (foregroundName ?? "").trim().split("/").pop()?.toLowerCase() ?? "";
  if (base === "claude" || base === "claude-code") return "claude-code";
  if (base === "codex") return "codex";
  if (/^muse-bin-\d/u.test(base)) return null;
  return null;
}

export function hibernationWakePrelude(pane: HibernatedAgentPane, resumedAt = Date.now()): string {
  const age = resumedAt - pane.hibernatedAt;
  const when =
    age < 60_000
      ? "just now"
      : age < 3_600_000
        ? `${Math.round(age / 60_000)} min ago`
        : `${Math.round(age / 3_600_000)} h ago`;
  const scrollback = pane.scrollback ? `${pane.scrollback}\r\n` : "";
  return `${scrollback}\r\n[Woke ${pane.label} (hibernated ${when}). Resuming session ${pane.sessionId}.]\r\n`;
}
