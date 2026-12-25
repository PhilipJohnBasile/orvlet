// `workspace/roomTurn` (specs/model-rooms.md): runs one room participant turn in the workspace's
// runtime (a live session's app of that workspace, else a workspace-scoped runtime, like
// `workspace/generateText`), streams it as `workspace/roomTurnProgress` notifications for the
// caller's operation id, and waits for tool approvals answered with `workspace/roomTurnApproval`.
// Cancellation reuses the workspace model-request cancellation (`workspace/cancelGenerateText`).

import {
  ROOM_TURN_PROGRESS_NOTIFICATION,
  roomTurnApprovalParamsSchema,
  roomTurnParamsSchema,
  type RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { ProtocolRequestError, parseParams } from "./server-types.js";
import { createWorkspaceOrvletApp } from "./workspace-model-runtime.js";

/** A turn stops after 30 minutes (a slow local model with several tool calls stays well below). */
const ROOM_TURN_TIMEOUT_MS = 30 * 60_000;
const ROOM_TURN_TIMEOUT_CODE = -32032;

/** Tool approvals of room turns in flight, keyed by operation id and request id. */
export class RoomTurnApprovals {
  readonly #pending = new Map<string, Map<string, (decision: "allow" | "deny") => void>>();

  wait(operationId: string, requestId: string, signal: AbortSignal): Promise<"allow" | "deny"> {
    if (signal.aborted) return Promise.resolve("deny");
    return new Promise((resolve) => {
      const forOperation = this.#pending.get(operationId) ?? new Map<string, (decision: "allow" | "deny") => void>();
      this.#pending.set(operationId, forOperation);
      const finish = (decision: "allow" | "deny") => {
        signal.removeEventListener("abort", onAbort);
        forOperation.delete(requestId);
        if (forOperation.size === 0) this.#pending.delete(operationId);
        resolve(decision);
      };
      // Stopping the room denies the pending request.
      const onAbort = () => finish("deny");
      signal.addEventListener("abort", onAbort, { once: true });
      forOperation.set(requestId, finish);
    });
  }

  answer(rawParams: unknown): { accepted: boolean } {
    const params = parseParams(roomTurnApprovalParamsSchema, rawParams);
    const finish = this.#pending.get(params.operationId)?.get(params.requestId);
    if (!finish) return { accepted: false };
    finish(params.decision);
    return { accepted: true };
  }

  denyAll(operationId: string): void {
    // Deleting the visited entry while iterating a Map is safe.
    for (const finish of this.#pending.get(operationId)?.values() ?? []) finish("deny");
  }
}

export async function runWorkspaceRoomTurn(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  approvals: RoomTurnApprovals,
  abortSignal?: AbortSignal,
): Promise<RoomTurnResult> {
  const params = parseParams(roomTurnParamsSchema, rawParams);
  const { workspace, operationId, ...request } = params;
  // A session of another workspace is never borrowed, even when its path matches.
  const active = Array.from(context.sessions.values()).find((record) => record.workspace.workspaceKey === workspace.workspaceKey);
  const app =
    active?.app ??
    (await createWorkspaceOrvletApp(context, workspace, {
      env: context.deps.env,
      eventStore: context.deps.createSessionEventStore("workspace-room-turn"),
      runtimeConfig: { workingDirectory: workspace.workspacePath },
      sessionStore: context.deps.sessionStore,
      version: context.deps.version,
    }));
  const timeout = AbortSignal.timeout(ROOM_TURN_TIMEOUT_MS);
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
  try {
    return await app.runRoomTurn(request, {
      signal,
      onProgress: (progress) => {
        context.notify({ method: ROOM_TURN_PROGRESS_NOTIFICATION, params: { operationId, ...progress } });
      },
      requestApproval: async (approval) => {
        const waiting = approvals.wait(operationId, approval.requestId, signal);
        context.notify({ method: ROOM_TURN_PROGRESS_NOTIFICATION, params: { operationId, kind: "approval", ...approval } });
        return await waiting;
      },
    });
  } catch (error) {
    if (timeout.aborted && !abortSignal?.aborted) {
      throw new ProtocolRequestError(ROOM_TURN_TIMEOUT_CODE, "The turn took longer than 30 minutes and was stopped.");
    }
    throw error;
  } finally {
    approvals.denyAll(operationId);
    if (!active) await app.close?.();
  }
}
