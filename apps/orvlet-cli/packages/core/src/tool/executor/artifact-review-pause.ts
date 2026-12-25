// Artifact review policy (specs/review-feedback.md, section 2): after a successful Write, Edit or
// MultiEdit of an artifact file, the executor reads the project's policy and, when it asks, pauses
// the call on an `ArtifactReview` request through the same broker as tool approvals. The tool
// result is not returned to the turn loop until the user answers, so the model cannot continue.
// Modes do not skip it (Full access still pauses); the approval reviewer never answers it.
import { isAbsolute, relative } from "node:path";
import type { PermissionBrokerRequest, PermissionBrokerResult, TraceContext } from "@orvlet/contracts";
import {
  ARTIFACT_REVIEW_TOOL_NAME,
  artifactReviewRequired,
  isArtifactReviewPath,
  parseArtifactReviewPolicy,
} from "@orvlet/shared";
import type { ExecutableToolCall, ToolResultSerialization } from "../types.js";
import { emitPermissionRequested, emitPermissionResolved } from "./events.js";
import { loadProjectPermissionRuleset } from "./permission-rules-persistence.js";
import type { ToolExecutorDeps } from "./types.js";

export const ARTIFACT_REVIEW_RULE_ID = "artifact.review";
const REVIEWED_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

export interface ArtifactReviewOutcome {
  /** Appended to the tool result the model reads. */
  additionalContext: string;
  /** The user declined: stop the turn after this result. */
  stopTurn: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** `+`/`-` lines of the tool's structured patch, or the content's lines for a new file. */
export function countArtifactChangedLines(output: unknown): number {
  const record = asRecord(output);
  const hunks = Array.isArray(record.structuredPatch) ? record.structuredPatch : [];
  let changed = 0;
  for (const hunk of hunks) {
    const lines = asRecord(hunk).lines;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (typeof line === "string" && (line.startsWith("+") || line.startsWith("-"))) changed += 1;
    }
  }
  if (changed === 0 && record.type === "create" && typeof record.content === "string") {
    const content = record.content.replace(/\n$/, "");
    changed = content.length === 0 ? 0 : content.split("\n").length;
  }
  return changed;
}

function reviewedPath(toolName: string, input: unknown, output: unknown): string | undefined {
  if (!REVIEWED_TOOLS.has(toolName)) return undefined;
  const fromOutput = asRecord(output).filePath;
  const fromInput = asRecord(input).file_path;
  const path = typeof fromOutput === "string" && fromOutput ? fromOutput : typeof fromInput === "string" ? fromInput : undefined;
  return path && isArtifactReviewPath(path) ? path : undefined;
}

function displayPath(path: string, workingDirectory: string): string {
  if (!isAbsolute(path)) return path;
  const inside = relative(workingDirectory, path);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path;
}

export function artifactReviewOutcome(file: string, result: PermissionBrokerResult | undefined): ArtifactReviewOutcome {
  if (result?.decision === "allow" || result?.decision === "modify") {
    return { additionalContext: `The user reviewed ${file} and approved it.`, stopTurn: false };
  }
  const feedback = result?.decision === "deny" ? result.artifactReviewFeedback?.trim() : undefined;
  if (feedback) {
    return { additionalContext: `The user reviewed ${file} and asked for changes: ${feedback}`, stopTurn: false };
  }
  return {
    additionalContext: `The user did not approve ${file}. Stop and wait for the user's instructions.`,
    stopTurn: true,
  };
}

/** Adds the review's answer to the result text the model reads (and to the stored content). */
export function appendArtifactReviewNote(
  serialization: ToolResultSerialization,
  outcome: ArtifactReviewOutcome | undefined,
): ToolResultSerialization {
  if (!outcome) return serialization;
  const note = `\n\n[Artifact review] ${outcome.additionalContext}`;
  const modelContent = serialization.modelContent;
  return {
    ...serialization,
    content: `${serialization.content}${note}`,
    ...(modelContent === undefined
      ? {}
      : {
          modelContent:
            typeof modelContent === "string" ? `${modelContent}${note}` : [...modelContent, { type: "text" as const, text: note.trimStart() }],
        }),
  };
}

/**
 * Pauses after an artifact write when the project's policy asks for a review. Returns undefined
 * when no review is needed (other tools, other files, the policy says no).
 */
export async function runArtifactReviewPause(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  input: unknown,
  output: unknown,
  traceContext: TraceContext,
  signal: AbortSignal | undefined,
): Promise<ArtifactReviewOutcome | undefined> {
  const path = reviewedPath(toolCall.name, input, output);
  if (!path) return undefined;
  const policy = parseArtifactReviewPolicy((await loadProjectPermissionRuleset(deps))?.artifactReview);
  const changedLines = countArtifactChangedLines(output);
  if (!artifactReviewRequired(policy, changedLines)) return undefined;

  const file = displayPath(path, deps.getWorkingDirectory());
  const requestId = `perm_${crypto.randomUUID()}`;
  const reviewCall: ExecutableToolCall = { ...toolCall, name: ARTIFACT_REVIEW_TOOL_NAME };
  const reviewInput = { file_path: path, changedLines };
  const reason = `Review ${file} before Orvlet continues.`;
  await emitPermissionRequested(deps, reviewCall, reviewInput, requestId, "medium", reason, [], traceContext, {
    optionsPolicy: "artifact-review",
  });
  let result: PermissionBrokerResult | undefined;
  try {
    result = await deps.permissionBroker.requestPermission(
      {
        input: reviewInput,
        mode: deps.getMode(),
        reason,
        requestId,
        requestedAt: new Date(),
        riskLevel: "medium",
        ruleId: ARTIFACT_REVIEW_RULE_ID,
        sessionId: deps.sessionId,
        optionsPolicy: "artifact-review",
        toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
        toolName: ARTIFACT_REVIEW_TOOL_NAME,
        traceId: traceContext.traceId,
        turnId: traceContext.turnId ?? deps.turnId,
      },
      { ...(signal ? { signal } : {}), timeoutMs: deps.permissionTimeoutMs },
    );
  } catch (error) {
    result = undefined;
    deps.logger?.warn("Artifact review request failed", {
      event: "tool.artifact_review.failed",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  const outcome = artifactReviewOutcome(file, result);
  await emitPermissionResolved(
    deps,
    reviewCall,
    requestId,
    {
      // The file was written either way; the tool row settles as a success, and the review's
      // answer is in the reason and in the result the model reads.
      decision: "allow",
      reason: outcome.stopTurn ? "Not approved" : result?.decision === "deny" ? "Changes requested" : "Reviewed",
      resolvedAt: new Date(),
    },
    traceContext,
  );
  return outcome;
}
