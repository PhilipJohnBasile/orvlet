// Runtime side of the approval reviewer (specs/approval-reviewer.md). The runtime owns the session
// context the reviewer needs — workspace root, goal, last user message and the model — so the
// review runs here: hard limits first (no model call for a limited request), then one call to the
// "Approval reviewer" role model, or the session model when the role is unset, without tools and
// with minimal reasoning. Resolving the request is the caller's job (the interaction registry).

import { TERMINAL_WRITE_TOOL_NAME } from "@orvlet/contracts";
import { terminalWriteReviewInput } from "../tool/executor/shell-policy-subject.js";
import { terminalInputTracker } from "../tool/terminal-input-tracker.js";
import { readModelVisibleMessages } from "../session-context/private-messages.js";
import type { MessageWithParts, TraceContext } from "@orvlet/contracts";
import {
  APPROVAL_REVIEW_QUERY_SOURCE,
  resolveReviewerWorkspaceKey,
  type ApprovalReviewerActiveMode,
} from "@orvlet/shared/approval-reviewer";
import {
  buildApprovalReviewerMessages,
} from "../permission/reviewer/prompt.js";
import { runApprovalReview, requireApprovalReviewContext, type ApprovalReviewOutcome } from "../permission/reviewer/review.js";
import { resolveUsableRoleSelection } from "./helpers/model-role.js";
import { resolveRuntimeProjectFolders } from "./helpers/project-folders.js";
import { generateWorkspaceText } from "./methods/workspace-generate-text.js";
import { defaultShellPolicySettingsReader } from "./shell-policy-review.js";
import type { AgentRuntimeInternal } from "./internal.js";
import type { ApprovalReviewRequest } from "./runtime-method-types.js";
export type { ApprovalReviewRequest } from "./runtime-method-types.js";

const APPROVAL_REVIEW_MAX_OUTPUT_TOKENS = 1_024;

/**
 * With the user's own review instructions, a request Orvlet rates high or critical risk is never
 * approved automatically: the reviewer's verdict is only a recommendation (specs/approval-reviewer.md).
 */
export function effectiveApprovalReviewerMode(
  request: Pick<ApprovalReviewRequest, "mode" | "instructions" | "riskLevel">,
): ApprovalReviewerActiveMode {
  return request.mode !== "suggest" &&
    request.instructions?.trim() &&
    (request.riskLevel === "high" || request.riskLevel === "critical")
    ? "suggest"
    : request.mode;
}

/** Runs one review for this session. Never throws: failures are escalations or aborts. */
export async function reviewApprovalRequest(
  this: AgentRuntimeInternal,
  request: ApprovalReviewRequest,
  options: { signal?: AbortSignal; traceContext?: TraceContext } = {},
): Promise<ApprovalReviewOutcome> {
  // A private `!!` command is never shown to a model: the user answers its approval.
  if (this.privateShellCommandActive) return { kind: "aborted" };
  const workspaceRoot = this.workspaceRoot;
  const additionalWorkspaceRoots = await resolveRuntimeProjectFolders(this);
  const mode = effectiveApprovalReviewerMode(request);
  // A terminal submit is judged with its whole line, as the shell policy sees it.
  const reviewInput =
    request.toolName === TERMINAL_WRITE_TOOL_NAME
      ? terminalWriteReviewInput(request.input, String(this.sessionId), terminalInputTracker)
      : request.input;
  return runApprovalReview({
    mode,
    timeoutMs: request.timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    facts: {
      toolName: request.toolName,
      input: reviewInput,
      riskLevel: request.riskLevel,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(additionalWorkspaceRoots.length > 0 ? { additionalWorkspaceRoots } : {}),
      ...(request.homeDirectory ? { homeDirectory: request.homeDirectory } : {}),
      ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
      ...(request.rules?.hardDeny?.length ? { userHardDeny: request.rules.hardDeny } : {}),
    },
    generate: async (abortSignal) => {
      const selection =
        resolveUsableRoleSelection(this, "approvalReviewer") ?? this.getSessionModelSelection();
      if (!selection) throw new Error("No model is available for the approval reviewer");
      const [goal, lastUserMessage, shellPolicy] = await Promise.all([
        readGoal(this),
        readLastUserMessage(this),
        defaultShellPolicySettingsReader()
          .read()
          .catch(() => undefined),
      ]);
      const policy = shellPolicy?.active ? shellPolicy.policy : undefined;
      abortSignal.throwIfAborted();
      requireApprovalReviewContext(mode, goal, lastUserMessage);
      const workspaceKey = resolveReviewerWorkspaceKey({
        workspacePath: workspaceRoot,
        workspaceIdentity: request.workspaceIdentity,
      });
      const resolvedEnvNotes =
        request.environmentNotes ??
        request.environmentNotesByWorkspace?.[workspaceKey] ??
        (workspaceRoot ? request.environmentNotesByWorkspace?.[workspaceRoot] : undefined);
      const messages = buildApprovalReviewerMessages({
        mode,
        toolName: request.toolName,
        input: reviewInput,
        riskLevel: request.riskLevel,
        ...(workspaceRoot ? { workspacePath: workspaceRoot } : {}),
        ...(request.homeDirectory ? { homeDirectory: request.homeDirectory } : {}),
        ...(goal ? { goal } : {}),
        ...(lastUserMessage ? { lastUserMessage } : {}),
        ...(request.recentOutcomes ? { recentOutcomes: request.recentOutcomes } : {}),
        ...(policy ? { policy } : {}),
        ...(request.instructions ? { instructions: request.instructions } : {}),
        ...(request.rules ? { rules: request.rules } : {}),
        ...(resolvedEnvNotes ? { environmentNotes: resolvedEnvNotes } : {}),
      });
      const result = await generateWorkspaceText.call(
        this,
        {
          selection,
          messages,
          querySource: APPROVAL_REVIEW_QUERY_SOURCE,
          maxOutputTokens: APPROVAL_REVIEW_MAX_OUTPUT_TOKENS,
        },
        { abortSignal, traceContext: options.traceContext ?? this.rootTraceContext },
      );
      return result.text;
    },
  });
}

async function readGoal(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  try {
    const target = await runtime.sessionStore?.readTarget?.({ sessionID: runtime.sessionId });
    return target?.objective?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readLastUserMessage(runtime: AgentRuntimeInternal): Promise<string | undefined> {
  try {
    // Private `!!` messages never reach the approval reviewer.
    const messages = await readModelVisibleMessages(runtime.sessionStore, runtime.sessionId);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const text = visibleUserText(messages[index]!);
      if (text) return text;
    }
  } catch {
    // Missing context only makes the reviewer more cautious.
  }
  return undefined;
}

function visibleUserText(message: MessageWithParts): string | undefined {
  const info = message.info as MessageWithParts["info"] & {
    synthetic?: boolean;
    visibility?: string;
    summary?: unknown;
  };
  if (info.role !== "user" || info.synthetic === true || info.visibility === "model-only") {
    return undefined;
  }
  if (info.summary) return undefined;
  const text = message.parts
    .map((part) =>
      part.type === "text" && !(part as { synthetic?: boolean }).synthetic
        ? (part as { text: string }).text
        : "",
    )
    .join("\n")
    .trim();
  return text || undefined;
}
