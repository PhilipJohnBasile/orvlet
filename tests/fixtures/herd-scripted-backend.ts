// A scripted pane backend for the Herd socket server: two panes in one workspace, recorded writes
// and reports, status changes pushed to watchers, and hibernation records (row 2389).
import type { HerdSocketBackend } from "../../packages/services/src/herd/app/ports.ts";
import type { OrvletPaneView, PaneReport } from "../../packages/services/src/herd/app/paneStatusTracker.ts";
import { createHerdIdMap } from "../../packages/services/src/herd/domain/herdIds.ts";
import type { AgentHibernationOutcome, AgentWakeOutcome, HibernatedAgentPane } from "../../packages/shared/src/terminal-hibernation.ts";

export function scriptedBackend() {
  const panes: OrvletPaneView[] = [
    { terminalId: "3", workspaceKey: "/work/api", cwd: "/work/api", agent: "claude", status: "working", title: "Claude Code" },
    { terminalId: "4", workspaceKey: "/work/api", cwd: "/work/api", agent: null, status: "unknown", title: null },
  ];
  const listeners = new Set<(panes: OrvletPaneView[]) => void>();
  const sent: Array<[string, string]> = [];
  const reports: Array<[string, PaneReport]> = [];
  const hibernated: HibernatedAgentPane[] = [];
  const backend: HerdSocketBackend = {
    ids: createHerdIdMap(),
    panes: async () => panes,
    read: async (terminalId, lines) => `output of ${terminalId} (${lines})`,
    send: async (terminalId, text) => void sent.push([terminalId, text]),
    report: (terminalId, report) => void reports.push([terminalId, report]),
    release: () => undefined,
    watch: (listener) => {
      listeners.add(listener);
      listener(panes);
      return () => listeners.delete(listener);
    },
    hibernate: async (terminalId): Promise<AgentHibernationOutcome> => {
      const pane = panes.find((entry) => entry.terminalId === terminalId);
      if (!pane) return { ok: false, message: "This terminal has closed." };
      if (pane.agent !== "claude") return { ok: false, message: "Only Claude Code and Codex panes can hibernate." };
      const record: HibernatedAgentPane = {
        id: `hibernated-${terminalId}`,
        workspaceKey: pane.workspaceKey,
        cwd: pane.cwd,
        agentId: "claude-code",
        label: "Claude Code",
        sessionId: "11111111-2222-3333-4444-555555555555",
        scrollback: "CLAUDE-READY-2389\r\n",
        hibernatedAt: 1_760_000_000_000,
      };
      hibernated.unshift(record);
      panes.splice(panes.indexOf(pane), 1);
      for (const listener of listeners) listener([...panes]);
      return { ok: true, pane: record };
    },
    hibernated: async () => [...hibernated],
    wake: async (id): Promise<AgentWakeOutcome> => {
      const index = hibernated.findIndex((entry) => entry.id === id);
      if (index < 0) return { ok: false, message: "That hibernated agent is unknown or was already woken." };
      const [record] = hibernated.splice(index, 1);
      const terminalId = String(100 + panes.length);
      panes.push({ terminalId, workspaceKey: record!.workspaceKey, cwd: record!.cwd, agent: "claude", status: "working", title: "Claude Code" });
      for (const listener of listeners) listener([...panes]);
      return { ok: true, terminalId, pane: record! };
    },
  };
  const setStatus = (terminalId: string, status: OrvletPaneView["status"]) => {
    const pane = panes.find((entry) => entry.terminalId === terminalId)!;
    pane.status = status;
    for (const listener of listeners) listener([...panes]);
  };
  return { backend, sent, reports, setStatus };
}
