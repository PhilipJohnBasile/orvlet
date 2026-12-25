// Agent tools for editable motion on the Host that owns the workspace (specs/editable-motion.md,
// "Agent tools"). The agent runtime's `interaction/motion` request reaches the same motion service
// the design canvas uses, scoped to the runtime's own workspace binding and to its own task
// (taskId = the agent session id); the service checks that the task belongs to the workspace at
// admission and again before an edit is committed.
import { createHash } from "node:crypto";
import {
  MOTION_CONFLICT_PREFIX,
  MOTION_STALE_PREFIX,
  motionFromOutline,
  motionSceneStarts,
  motionDurationMs,
  type MotionState,
  type MotionOperation,
} from "@orvlet/shared/motion";
import type {
  OrvletMotionDocumentSummary,
  OrvletMotionOperation,
  OrvletMotionResponse,
  OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { IArtifactService } from "../artifacts/artifact.js";

export interface MotionAgentRequest {
  workspace: OrvletWorkspaceRef;
  sessionId: string;
  requestId: string;
  operation: OrvletMotionOperation;
}

function summarize(state: MotionState): OrvletMotionDocumentSummary {
  const starts = motionSceneStarts(state.document);
  return {
    docId: state.docId,
    title: state.document.title,
    versionHash: state.versionHash,
    headHash: state.headHash,
    durationMs: motionDurationMs(state.document),
    width: state.document.width,
    height: state.document.height,
    fps: state.document.fps,
    versions: state.versions.length,
    ...(state.created !== undefined ? { created: state.created } : {}),
    scenes: state.document.scenes.map((scene, index) => ({
      id: scene.id,
      name: scene.name,
      startMs: starts[index] ?? 0,
      durationMs: scene.durationMs,
      elements: scene.elements.map((element) => ({
        id: element.id,
        type: element.type,
        ...(element.type === "text" ? { text: element.text } : {}),
        ...(element.type === "chart" ? { points: element.points.map((p) => ({ label: p.label, value: p.value })) } : {}),
      })),
    })),
  };
}

function failure(error: unknown): OrvletMotionResponse {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.startsWith(MOTION_STALE_PREFIX)
    ? "stale"
    : message.startsWith(MOTION_CONFLICT_PREFIX)
      ? "conflict"
      : /^Unknown motion (document|version)/u.test(message)
        ? "not_found"
        : error instanceof Error && error.name === "ZodError"
          ? "invalid"
          : "failed";
  const headHash = (error as { headHash?: unknown } | null)?.headHash;
  return {
    ok: false,
    code,
    errorMessage: message.slice(0, 4_000),
    ...((code === "stale" || code === "conflict") && typeof headHash === "string" && /^[a-f0-9]{64}$/u.test(headHash) ? { headHash } : {}),
  };
}

/** Builds the Host handler; `artifacts` is read per request so the Host can wire it late. */
export function createMotionAgentHost(artifacts: () => IArtifactService | undefined): (request: MotionAgentRequest) => Promise<OrvletMotionResponse> {
  return async (request) => {
    const service = artifacts();
    if (!service?.createMotion || !service.readMotion || !service.listMotion || !service.editMotion) {
      return { ok: false, code: "unavailable", errorMessage: "Editable motion is not available on this Orvlet host." };
    }
    const scope = {
      taskId: request.sessionId,
      workspacePath: request.workspace.workspacePath,
      ...(request.workspace.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspace.workspaceIdentity.trim() } : {}),
    };
    const operation = request.operation;
    try {
      switch (operation.kind) {
        case "create": {
          let document;
          try {
            document = motionFromOutline(operation.outline);
          } catch (error) {
            return { ok: false, code: "invalid", errorMessage: `The outline is not valid: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4_000) };
          }
          // Idempotent per tool call: a repeated request returns the first document.
          const requestId = `agent-${createHash("sha256").update(`${request.sessionId}\0${request.requestId}`).digest("hex").slice(0, 32)}`;
          return { ok: true, document: summarize(await service.createMotion({ ...scope, requestId, document })) };
        }
        case "read":
          return { ok: true, document: summarize(await service.readMotion({ ...scope, docId: operation.docId })) };
        case "list":
          return {
            ok: true,
            documents: (await service.listMotion(scope)).map((entry) => ({
              docId: entry.docId,
              title: entry.title,
              headHash: entry.headHash,
              durationMs: entry.durationMs,
            })),
          };
        case "edit":
          return {
            ok: true,
            document: summarize(
              await service.editMotion({
                ...scope,
                docId: operation.docId,
                baseVersionHash: operation.baseVersionHash,
                // The store validates every operation against the base version before applying any.
                operations: operation.operations as MotionOperation[],
                ...(operation.rebase ? { rebase: true } : {}),
              }),
            ),
          };
      }
    } catch (error) {
      return failure(error);
    }
  };
}
