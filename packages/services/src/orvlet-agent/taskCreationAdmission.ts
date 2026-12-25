// Durable ordinary-task creation admission. Spec: specs/task-fan-out-row3141.md.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { orvletTaskCreationOperationSchema, resolveWorkspaceKey, type OrvletSessionStateSnapshot, type TraceId } from "@orvlet/shared";
import { getOrvletDataRootDir } from "../paths.js";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { IOrvletAgentService } from "./orvletAgent.js";

type Create = Parameters<IOrvletTaskService["createTask"]>[0];
const receiptSchema = z.object({
  version: z.literal(1), operationId: z.string().min(1), request: z.string(),
  traceId: z.string().uuid(), phase: z.enum(["planned", "accepted"]), taskId: z.string().min(1).optional(),
}).strict();

/** The task facade owns these receipts; the runtime remains the session persistence owner. */
export async function admitTaskCreation(
  params: Create,
  agent: Pick<IOrvletAgentService, "listSessions" | "resumeSession">,
  create: (traceId: TraceId, operation: import("@orvlet/shared").OrvletTaskCreationOperation) => Promise<OrvletSessionStateSnapshot>,
): Promise<OrvletSessionStateSnapshot> {
  const operationId = params.creationOperationId;
  if (!operationId || operationId.length > 200) throw new Error("Invalid task creation operation id.");
  if (params.draftSessionId || params.deferPersistenceUntilFirstPrompt) {
    throw new Error("Durable task creation cannot reuse an ephemeral draft.");
  }
  const { reconcileCreationOnly: _reconcile, ...frozen } = params;
  const request = JSON.stringify(frozen);
  const operation = orvletTaskCreationOperationSchema.parse({ id: operationId, requestHash: createHash("sha256").update(request).digest("hex"),
    configuration: { ...(params.modelSelection ? { model: params.modelSelection } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.modelSelection?.options?.reasoningLevel ? { thoughtLevel: params.modelSelection.options.reasoningLevel } : {}),
      ...(params.agentProfile ? { agentProfile: params.agentProfile } : {}),
      ...(params.permissionProfile ? { permissionProfile: params.permissionProfile } : {}) } });
  const root = join(getOrvletDataRootDir(), "task-creation", "v1");
  const file = join(root, `${createHash("sha256").update(operationId).digest("hex")}.json`);
  await mkdir(root, { recursive: true });
  let receipt: z.infer<typeof receiptSchema>;
  let admitted = false;
  try {
    receipt = receiptSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (params.reconcileCreationOnly) throw new Error("Task creation is uncertain: its admission receipt is missing.");
    receipt = { version: 1, operationId, request, traceId: randomUUID(), phase: "planned" };
    // Exclusive admission: another invocation/process cannot launch this operation again.
    await writeFile(file, `${JSON.stringify(receipt)}\n`, { flag: "wx", mode: 0o600 });
    admitted = true;
  }
  if (receipt.operationId !== operationId || receipt.request !== request) {
    throw new Error("The task creation operation has different frozen metadata.");
  }
  const target = { workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}) };
  let snapshot: OrvletSessionStateSnapshot;
  if (admitted) {
    snapshot = await create(receipt.traceId as TraceId, operation);
  } else {
    const found = await agent.listSessions({ ...target, traceId: receipt.traceId, creationOperation: operation, includeArchived: true, limit: 2 });
    if (found.length !== 1 || (receipt.taskId && found[0]?.sessionId !== receipt.taskId)) {
      throw new Error("Task creation is uncertain: no unique owner-bound session receipt was found.");
    }
    snapshot = await agent.resumeSession({ ...target, sessionId: found[0]!.sessionId,
      ...(params.toolAllowlist ? { toolAllowlist: params.toolAllowlist } : {}),
    });
  }
  if (snapshot.session.traceId !== receipt.traceId ||
      snapshot.session.workspace.workspacePath !== target.workspacePath ||
      resolveWorkspaceKey(snapshot.session.workspace) !== resolveWorkspaceKey(target) ||
      (params.modelSelection && JSON.stringify(snapshot.settings.model.current) !== JSON.stringify(params.modelSelection))) {
    throw new Error("Task creation is uncertain: the runtime session does not match its exact receipt.");
  }
  if (params.mode && snapshot.session.mode !== params.mode) {
    throw new Error("Task creation is uncertain: the runtime mode does not match its receipt.");
  }
  receipt.phase = "accepted";
  receipt.taskId = snapshot.session.sessionId;
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  return snapshot;
}
