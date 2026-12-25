// Spec: specs/task-fan-out-row3141.md. The runtime owns acceptance of an empty task creation.
import { z } from "zod";
import type { SessionInfo, SessionStorePort } from "@orvlet/contracts";
import { orvletTaskCreationOperationSchema, orvletWorkspaceRefSchema, resolveWorkspaceKey,
  type OrvletSessionCreateParams } from "@orvlet/shared";

const TYPE = "host/task-creation/v1";
const receiptSchema = z.object({
  operation: orvletTaskCreationOperationSchema, traceId: z.string().min(1),
  workspace: orvletWorkspaceRefSchema,
  metadata: z.unknown(),
}).strict();

/** Acceptance is saved only after the actual runtime's ordinary persistence finishes. */
export async function acceptTaskCreation(
  store: SessionStorePort | undefined,
  runtime: { ensureSessionPersistedForExternalActivity(title: string): Promise<void> },
  sessionId: string,
  traceId: string,
  params: OrvletSessionCreateParams,
): Promise<void> {
  if (!params.creationOperation) return;
  if (!store?.saveSessionEntry || params.persistence === "deferred" || params.importedHistory || params.temporary) {
    throw new Error("Durable task creation requires ordinary persistent session storage.");
  }
  await runtime.ensureSessionPersistedForExternalActivity("New session");
  const session = await store.getSession(sessionId as never);
  if (!session || session.traceID !== traceId ||
      (session.workspaceID?.trim() || session.path || session.directory) !== resolveWorkspaceKey(params.workspace)) {
    throw new Error("The runtime did not persist the exact task creation identity.");
  }
  const at = Date.now();
  await store.saveSessionEntry({ id: `${sessionId}:host-creation`, sessionID: sessionId as never,
    type: TYPE, touchSession: false, time: { created: at, updated: at },
    data: receiptSchema.parse({ operation: params.creationOperation, traceId, workspace: params.workspace,
      metadata: { model: params.model, thoughtLevel: params.thoughtLevel, mode: params.mode,
        permissionProfile: params.permissionProfile, agentProfile: params.agentProfile } }) });
}

/** Exact stored acceptance, not a search by model/title/path. Missing or corrupt proof stays held. */
export async function matchesTaskCreation(
  store: SessionStorePort | undefined,
  session: SessionInfo,
  operation: z.infer<typeof orvletTaskCreationOperationSchema>,
): Promise<boolean> {
  if (!store?.sessionEntries) return false;
  const entries = await store.sessionEntries({ sessionID: session.id, type: TYPE });
  if (entries.length !== 1 || entries[0]?.id !== `${session.id}:host-creation`) return false;
  const parsed = receiptSchema.safeParse(entries[0].data);
  if (!parsed.success) return false;
  return JSON.stringify(parsed.data.operation) === JSON.stringify(operation) &&
    parsed.data.traceId === session.traceID && parsed.data.workspace.workspacePath === (session.path || session.directory) &&
    resolveWorkspaceKey(parsed.data.workspace) === (session.workspaceID?.trim() || session.path || session.directory);
}

/** An accepted creation cannot resume without the profile snapshots its owner promised. */
export async function assertTaskCreationProfiles(
  store: SessionStorePort | undefined,
  sessionId: string,
  restored: { agentProfile: { id: string } | null; permissionProfile: { id: string } | null },
): Promise<void> {
  const entries = await store?.sessionEntries?.({ sessionID: sessionId as never, type: TYPE });
  if (!entries?.length) return; // Legacy sessions never claimed creation-specific profile proof.
  if (entries.length !== 1 || entries[0]?.id !== `${sessionId}:host-creation`) {
    throw new Error("The required creation profile receipt is missing or ambiguous.");
  }
  const receipt = receiptSchema.parse(entries[0].data);
  const expected = receipt.operation.configuration;
  if (expected.permissionProfile && restored.permissionProfile?.id !== expected.permissionProfile.id) {
    throw new Error("The required permission profile snapshot could not be restored.");
  }
  if (expected.agentProfile && expected.agentProfile !== "default" && restored.agentProfile?.id !== expected.agentProfile) {
    throw new Error("The required agent profile snapshot could not be restored.");
  }
}
