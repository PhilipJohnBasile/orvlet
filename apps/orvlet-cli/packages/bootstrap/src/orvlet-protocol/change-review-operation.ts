// `workspace/reviewChanges` (specs/change-review.md): runs one read-only review in the task's session
// when it is live in this workspace, otherwise in a workspace-scoped runtime, and reports progress
// as `workspace/reviewChangesProgress` notifications for the caller's operation id. Cancellation
// reuses the workspace model-request cancellation (`workspace/cancelGenerateText`).

import {
  CHANGE_REVIEW_PROGRESS_NOTIFICATION,
  CHANGE_REVIEW_TIMEOUT_MS,
  changeReviewParamsSchema,
  type ChangeReviewResult,
} from "@orvlet/shared/change-review";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { ProtocolRequestError, parseParams } from "./server-types.js";
import { createWorkspaceOrvletApp } from "./workspace-model-runtime.js";

/** Protocol error code of a review that ran past its time limit. */
const CHANGE_REVIEW_TIMEOUT_CODE = -32031;

export async function reviewWorkspaceChanges(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
): Promise<ChangeReviewResult> {
  const params = parseParams(changeReviewParamsSchema, rawParams);
  const workspaceKey = params.workspace.workspaceKey;
  const sessionRecord = params.sessionId ? context.sessions.get(params.sessionId) : undefined;
  // A session of another workspace is never borrowed, even when its path matches.
  const active =
    (sessionRecord && sessionRecord.workspace.workspaceKey === workspaceKey ? sessionRecord : undefined) ??
    Array.from(context.sessions.values()).find((record) => record.workspace.workspaceKey === workspaceKey);
  const app =
    active?.app ??
    (await createWorkspaceOrvletApp(context, params.workspace, {
      env: context.deps.env,
      eventStore: context.deps.createSessionEventStore("workspace-review-changes"),
      runtimeConfig: { workingDirectory: params.workspace.workspacePath },
      sessionStore: context.deps.sessionStore,
      version: context.deps.version,
    }));
  const timeout = AbortSignal.timeout(CHANGE_REVIEW_TIMEOUT_MS);
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
  try {
    return await app.reviewChanges(
      {
        sourceLabel: params.sourceLabel,
        files: params.files,
        ...(params.reviewers ? { reviewers: params.reviewers } : {}),
        ...(params.mode ? { mode: params.mode } : {}),
        ...(params.modelSelection && !params.reviewers ? { modelSelection: params.modelSelection } : {}),
      },
      {
        signal,
        onProgress: (progress) => {
          context.notify({
            method: CHANGE_REVIEW_PROGRESS_NOTIFICATION,
            params: { operationId: params.operationId, ...progress },
          });
        },
      },
    );
  } catch (error) {
    if (timeout.aborted && !abortSignal?.aborted) {
      throw new ProtocolRequestError(
        CHANGE_REVIEW_TIMEOUT_CODE,
        "The review took longer than 10 minutes and was stopped.",
      );
    }
    throw error;
  } finally {
    if (!active) await app.close?.();
  }
}
