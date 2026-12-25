// Host side of the interrupted-turn terminal receipt request
// (specs/interrupted-terminal-scrollback-v153-row-1230.md): validates the agent's reverse request,
// refuses any workspace other than the runtime's own, and answers from the terminal owner by the
// runtime's workspace key (`workspaceIdentity?.trim() || workspacePath`).
import {
  orvletInterruptedTerminalSnapshotRequestParamsSchema,
  resolveWorkspaceKey,
  type OrvletInterruptedTerminalSnapshotResponse,
} from "@orvlet/shared";
import { providerAuthWorkspaceMatches } from "../model-provider/providerRequestAuth.js";

export type InterruptedTerminalSnapshotAnswer =
  | { response: OrvletInterruptedTerminalSnapshotResponse }
  | { error: { code: number; message: string } };

export function answerInterruptedTerminalSnapshotRequest(
  rawParams: unknown,
  runtimeWorkspace: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
  snapshot: ((request: { workspaceKey: string }) => OrvletInterruptedTerminalSnapshotResponse) | undefined,
): InterruptedTerminalSnapshotAnswer {
  const parsed = orvletInterruptedTerminalSnapshotRequestParamsSchema.safeParse(rawParams);
  if (!parsed.success) return { error: { code: -32602, message: "Invalid terminal snapshot request params" } };
  if (!providerAuthWorkspaceMatches(parsed.data.workspace, runtimeWorkspace)) {
    return { error: { code: -32602, message: "Terminal snapshot workspace does not match this runtime." } };
  }
  if (!snapshot) return { response: { ok: false, errorMessage: "This host has no integrated terminals." } };
  try {
    return { response: snapshot({ workspaceKey: resolveWorkspaceKey(runtimeWorkspace) }) };
  } catch (error) {
    return { response: { ok: false, errorMessage: error instanceof Error ? error.message : String(error) } };
  }
}
