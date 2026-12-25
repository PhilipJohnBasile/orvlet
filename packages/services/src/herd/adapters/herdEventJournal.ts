import { randomUUID } from "node:crypto";
import type { HerdSocketBackend } from "../app/ports.js";
import type { OrvletPaneView } from "../app/paneStatusTracker.js";
import { HerdEventJournal } from "../domain/herdEventJournal.js";

/** One producer watches the backend independently of individual client connections. */
export async function createHerdEventJournal(backend: HerdSocketBackend) {
  const journal = new HerdEventJournal(randomUUID());
  let closed = false;
  const key = (pane: OrvletPaneView) => backend.ids.paneId(pane.workspaceKey, pane.terminalId);
  let previous = new Map((await backend.panes()).map((pane) => [key(pane), { ...pane }]));
  const sync = (panes: OrvletPaneView[]) => {
    if (closed) return;
    const next = new Map(panes.map((pane) => [key(pane), { ...pane }]));
    const beforePanes = previous; previous = next;
    for (const pane of panes) {
      const paneId = key(pane); const before = beforePanes.get(paneId);
      if (!before) journal.publish("pane.created", { pane_id: paneId });
      else if (before.status !== pane.status || before.agent !== pane.agent) {
        journal.publish("pane.agent_status_changed", { pane_id: paneId, agent: pane.agent?.slice(0, 200) ?? null, agent_status: pane.status });
      }
    }
    for (const paneId of beforePanes.keys()) if (!next.has(paneId)) journal.publish("pane.closed", { pane_id: paneId });
  };
  const stop = backend.watch(sync);
  return { journal, sync, close() { if (closed) return; closed = true; stop(); journal.close(); previous.clear(); } };
}
