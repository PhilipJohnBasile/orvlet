// Pane hibernation over the Herd socket (specs/terminal-agent-hibernation.md, row 2389). Kept out of
// herdSocketServer.ts so the socket's request switch stays within its file budget.
import type { HibernatedAgentPane } from "@orvlet/shared";
import type { HerdSocketBackend } from "../app/ports.js";
import type { OrvletPaneView } from "../app/paneStatusTracker.js";
import type { HerdIdMap } from "../domain/herdIds.js";

function summary(pane: HibernatedAgentPane, ids: HerdIdMap): Record<string, unknown> {
  return {
    hibernated_id: pane.id,
    workspace_id: ids.workspaceId(pane.workspaceKey),
    cwd: pane.cwd,
    agent: pane.agentId,
    label: pane.label,
    session_id: pane.sessionId,
    hibernated_at: new Date(pane.hibernatedAt).toISOString(),
    scrollback_bytes: Buffer.byteLength(pane.scrollback, "utf8"),
  };
}

/** Serves `pane.hibernated`, `pane.hibernate` and `pane.wake`; throws the socket's error shapes. */
export async function serveHibernation(input: {
  method: string;
  params: Record<string, unknown>;
  backend: HerdSocketBackend;
  ids: HerdIdMap;
  findPane(paneId: unknown): Promise<OrvletPaneView>;
  paneInfo(pane: OrvletPaneView): Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const { method, params, backend, ids } = input;
  if (method === "pane.hibernated") {
    if (!backend.hibernated) {
      throw Object.assign(new Error("Hibernation requires a local Orvlet Host."), { code: "unsupported_method" });
    }
    return { type: "pane_hibernated_list", panes: (await backend.hibernated()).map((pane) => summary(pane, ids)) };
  }
  if (method === "pane.hibernate") {
    if (!backend.hibernate) {
      throw Object.assign(new Error("Hibernation requires a local Orvlet Host."), { code: "unsupported_method" });
    }
    const pane = await input.findPane(params.pane_id);
    const outcome = await backend.hibernate(pane.terminalId);
    if (!outcome.ok) throw Object.assign(new Error(outcome.message), { code: "refused" });
    return { type: "pane_hibernated", pane: summary(outcome.pane, ids) };
  }
  if (method === "pane.wake") {
    if (!backend.wake) {
      throw Object.assign(new Error("Waking a hibernated pane requires a local Orvlet Host."), { code: "unsupported_method" });
    }
    const id = typeof params.hibernated_id === "string" ? params.hibernated_id : "";
    if (!id) throw Object.assign(new Error("hibernated_id is required"), { code: "invalid_params" });
    const outcome = await backend.wake(id);
    if (!outcome.ok) throw Object.assign(new Error(outcome.message), { code: "refused" });
    const woken = (await backend.panes()).find(
      (entry) => entry.terminalId === outcome.terminalId && entry.workspaceKey === outcome.pane.workspaceKey,
    );
    return {
      type: "pane_woke",
      pane: woken
        ? input.paneInfo(woken)
        : {
            pane_id: ids.paneId(outcome.pane.workspaceKey, outcome.terminalId),
            terminal_id: outcome.terminalId,
            workspace_id: ids.workspaceId(outcome.pane.workspaceKey),
            tab_id: `${ids.workspaceId(outcome.pane.workspaceKey)}:t1`,
            focused: false,
            cwd: outcome.pane.cwd,
            agent: outcome.pane.agentId,
            agent_status: "working",
          },
      hibernated_id: id,
    };
  }
  throw Object.assign(new Error(`unknown method ${method}`), { code: "unknown_method" });
}
