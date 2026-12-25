import { requireRecord } from "./record-access.js";
import type { V4CommandCoreHost } from "./types.js";
import type { OrvletApp } from "../../app/types.js";
/** Local admission check only: discovery is always an explicit task operation. */
export function assertExternalAgentOptionsReady(app: Pick<OrvletApp, "externalAgent">): void {
  const binding = app.externalAgent?.binding();
  if ((binding?.openCodeServerUrl || binding?.openCodeTarget) && !binding.selectedOptions?.model) throw new Error("Refresh the OpenCode task options and choose a reported model before sending a prompt.");
}

export function requireExternalAgentOptionsReadyRecord(host: V4CommandCoreHost, sessionId: string | null) {
  const record = requireRecord(host, sessionId);
  assertExternalAgentOptionsReady(record.app);
  return record;
}
