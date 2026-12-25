// The merged view of terminal agents (specs/herd.md, specs/herdr-integration.md). Pure.
import type { HerdrAgent, HerdrAgentStatus, HerdrPane, HerdrTab, HerdrWorkspace } from "@orvlet/shared/herdr-protocol";

/**
 * herdr's states plus `failed`, which only Orvlet's own panes show (an OSC 7501 `error` report,
 * specs/program-status-osc7501.md); herdr-compatible sockets report it as `done`.
 */
export type HerdAgentStatus = HerdrAgentStatus | "failed";

/** The state a herdr-compatible client understands. */
export function herdrCompatibleStatus(status: HerdAgentStatus): HerdrAgentStatus {
  return status === "failed" ? "done" : status;
}

export interface HerdPaneView {
  /** Where the pane lives: a herdr session (by socket path) or Orvlet's own runtime. */
  source: { kind: "herdr"; session: string; socketPath: string };
  paneId: string;
  workspaceId: string;
  workspaceLabel: string;
  tabId: string;
  tabLabel: string;
  /** The detected agent's display name, when herdr recognized one. */
  agent: string | null;
  status: HerdAgentStatus;
  title: string | null;
  focused: boolean;
}

export interface HerdrSnapshotInput {
  session: string;
  socketPath: string;
  workspaces: readonly HerdrWorkspace[];
  tabs: readonly HerdrTab[];
  panes: readonly HerdrPane[];
  agents: readonly HerdrAgent[];
}

/** One row per pane, agents first, then by workspace and tab labels. */
export function buildHerdrPaneViews(input: HerdrSnapshotInput): HerdPaneView[] {
  const workspaceLabel = new Map(input.workspaces.map((workspace) => [workspace.workspace_id, workspace.label]));
  const tabLabel = new Map(input.tabs.map((tab) => [tab.tab_id, tab.label]));
  const agentByPane = new Map(input.agents.map((agent) => [agent.pane_id, agent]));
  const rows = input.panes.map((pane): HerdPaneView => {
    const agent = agentByPane.get(pane.pane_id);
    const name = agent?.display_agent ?? agent?.agent ?? agent?.name ?? pane.display_agent ?? pane.agent ?? null;
    return {
      source: { kind: "herdr", session: input.session, socketPath: input.socketPath },
      paneId: pane.pane_id,
      workspaceId: pane.workspace_id,
      workspaceLabel: workspaceLabel.get(pane.workspace_id) ?? pane.workspace_id,
      tabId: pane.tab_id,
      tabLabel: tabLabel.get(pane.tab_id) ?? pane.tab_id,
      agent: name,
      status: agent?.agent_status ?? pane.agent_status,
      title: agent?.title ?? pane.title ?? null,
      focused: pane.focused,
    };
  });
  return rows.sort(
    (a, b) =>
      Number(b.agent !== null) - Number(a.agent !== null) ||
      a.workspaceLabel.localeCompare(b.workspaceLabel) ||
      a.tabLabel.localeCompare(b.tabLabel) ||
      a.paneId.localeCompare(b.paneId),
  );
}

/** A status change for one pane; unknown panes leave the view unchanged. */
export function applyHerdrStatusChange(
  rows: readonly HerdPaneView[],
  change: { paneId: string; status: HerdAgentStatus },
): HerdPaneView[] {
  return rows.map((row) => (row.paneId === change.paneId ? { ...row, status: change.status } : row));
}

/** Removes terminal control characters before text is sent to a pane, keeping tab and newline. */
export function sanitizePaneText(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (!control || char === "\t" || char === "\n") out += char;
  }
  return out;
}
