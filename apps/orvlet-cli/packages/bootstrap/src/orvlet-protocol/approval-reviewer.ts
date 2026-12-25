// Approval reviewer orchestration in the agent process (specs/approval-reviewer.md).
//
// Event order for one permission request:
//   permission_requested (core) → registry registration (broker) → permission_reviewer_updated
//   (reviewing) → permission_reviewer_updated (recommendation | escalated | paused) →
//   permission_resolved (user, or the reviewer through V4InteractionRegistry.resolveByReviewer).
// The prompt path is never blocked: the review runs beside the broker's request, and a user answer,
// a cancelled turn or a pause aborts it. Only the registry resolves requests.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  SessionEventType,
  type EventId,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionReviewerUpdatedPayload,
  type SessionEvent,
} from "@orvlet/contracts";
import {
  approvalReviewerDenialSchema,
  resolveApprovalReviewerTimeoutMs,
  type ApprovalReviewerActiveMode,
  type ApprovalReviewerState,
} from "@orvlet/shared/approval-reviewer";
import {
  REVIEWER_DENIAL_LOG_FILE_NAME,
  appendReviewerDenial,
  matchReviewerHardDeny,
  parseReviewerDenialLog,
  serializeReviewerDenialLog,
  type ApprovalReviewerDenialLogEntry,
} from "@orvlet/shared/approval-reviewer-rules";
import { recentSubjectForModel } from "@orvlet/core";
import type { V4InteractionRegistrationOptions } from "../orvlet-protocol-v4/interaction-registry.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { ApprovalReviewerSettingsReader } from "./approval-reviewer-settings.js";

export { ApprovalReviewerSettingsReader, defaultApprovalReviewerSettingsPath } from "./approval-reviewer-settings.js";

const MAX_RECENT_OUTCOMES = 5;
const MAX_REMEMBERED_SESSIONS = 200;
const MAX_LOGGED_REASON_LENGTH = 200;

/** The denial log (row 1819) sits next to the settings file, so Settings reads the same one. */
export function approvalReviewerDenialLogPath(settingsPath: string): string {
  return join(dirname(settingsPath), REVIEWER_DENIAL_LOG_FILE_NAME);
}

const denialLogWrites = new Map<string, Promise<unknown>>();

/** Adds one auto-mode refusal to the local log (newest first, 50 kept). Never throws. */
export async function recordApprovalReviewerDenial(
  settingsPath: string,
  entry: ApprovalReviewerDenialLogEntry,
): Promise<void> {
  const path = approvalReviewerDenialLogPath(settingsPath);
  const run = async () => {
    const current = parseReviewerDenialLog(await readFile(path, "utf8").catch(() => undefined));
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, serializeReviewerDenialLog(appendReviewerDenial(current, entry)), { mode: 0o600 });
    await rename(temporary, path);
  };
  const next = (denialLogWrites.get(path) ?? Promise.resolve()).then(run, run).catch(() => undefined);
  denialLogWrites.set(path, next);
  await next;
}

let defaultSettingsReader: ApprovalReviewerSettingsReader | undefined;
const recentOutcomesBySession = new Map<
  string,
  Array<{
    toolName: string;
    subject?: string;
    decision: "allow" | "deny";
    decidedBy: "user" | "reviewer";
  }>
>();

export interface ApprovalReviewHandle {
  /** Registration hooks for the interaction registry. */
  readonly registration: Pick<V4InteractionRegistrationOptions, "reviewer">;
  /** Called once the request settled (any path): stops the review and remembers the outcome. */
  settle(result: PermissionBrokerResult | undefined): void;
}

export interface StartApprovalReviewOptions {
  readonly signal?: AbortSignal;
  readonly settingsReader?: ApprovalReviewerSettingsReader;
  readonly homeDirectory?: string;
}

/**
 * Starts the reviewer for one permission request, or does nothing when the reviewer is off,
 * paused, or the request is not reviewable. Never throws and never delays the caller.
 */
export function startApprovalReview(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  options: StartApprovalReviewOptions = {},
): ApprovalReviewHandle {
  const sessionId = String(request.sessionId);
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  let settled = false;
  let active = false;

  const publish = (state: ApprovalReviewerState): void => {
    if (settled) return;
    void publishReviewerState(context, request, state);
  };

  const handle: ApprovalReviewHandle = {
    registration: {
      reviewer: {
        onPause: () => {
          if (settled) return;
          controller.abort();
          if (active) publish(context.v4Interactions.reviewerPauseState(sessionId));
        },
      },
    },
    settle(result) {
      if (settled) return;
      settled = true;
      controller.abort();
      options.signal?.removeEventListener("abort", onOuterAbort);
      if (result) rememberOutcome(sessionId, request, result);
    },
  };

  // Subagent and workflow-actor requests forwarded to a parent are never reviewed.
  if (request.origin) return handle;
  // The artifact review pause is the user's own review (specs/review-feedback.md).
  if (request.optionsPolicy === "artifact-review") return handle;

  void (async () => {
    const record = context.sessions.get(sessionId);
    if (!record) return;
    const reader =
      options.settingsReader ?? (defaultSettingsReader ??= new ApprovalReviewerSettingsReader());
    const loaded = await reader.read();
    if (loaded.error) {
      context.logger?.warn("Approval reviewer settings are invalid; the reviewer is off", {
        event: "approval_reviewer.settings_invalid",
        error: loaded.error,
      });
      return;
    }
    const mode = loaded.settings.mode;
    if (mode === "off" || controller.signal.aborted || settled) return;
    const activeMode: ApprovalReviewerActiveMode = mode;
    if (context.v4Interactions.isReviewerPaused(sessionId)) {
      publish(context.v4Interactions.reviewerPauseState(sessionId));
      return;
    }
    active = true;
    publish({ status: "reviewing", mode: activeMode });
    const workspaceIdentity = (record as { workspaceIdentity?: string }).workspaceIdentity;
    const outcome = await record.app.runtime.reviewApprovalRequest(
      {
        mode: activeMode,
        timeoutMs: resolveApprovalReviewerTimeoutMs(loaded.settings),
        toolName: request.toolName,
        input: request.input,
        riskLevel: request.riskLevel,
        ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
        homeDirectory: options.homeDirectory ?? homedir(),
        recentOutcomes: recentOutcomesBySession.get(sessionId) ?? [],
        ...(loaded.settings.instructions ? { instructions: loaded.settings.instructions } : {}),
        ...(loaded.settings.rules ? { rules: loaded.settings.rules } : {}),
        ...(loaded.settings.environmentNotesByWorkspace
          ? { environmentNotesByWorkspace: loaded.settings.environmentNotesByWorkspace }
          : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      },
      { signal: controller.signal, traceContext: record.traceContext },
    );
    if (outcome.kind === "aborted" || settled || controller.signal.aborted) return;
    // The user can change modes or policy while the model runs. Never apply a stale decision.
    const currentSettings = await reader.read();
    if (settled || controller.signal.aborted) return;
    if (!context.v4Interactions.isReviewerRegistrationCurrent(request.requestId, sessionId, handle.registration.reviewer)) return;
    if (currentSettings.error || currentSettings !== loaded) {
      publish({ status: "escalated", mode: activeMode, cause: "settings_changed" });
      return;
    }
    const logContext = {
      interactionId: request.requestId,
      sessionId,
      toolName: request.toolName,
      mode: activeMode,
    };
    if (outcome.kind === "approve" && activeMode !== "suggest") {
      const approval = { risk: "low" as const, reason: outcome.verdict.reason };
      const resolved = context.v4Interactions.resolveByReviewer(
        request.requestId,
        sessionId,
        approval,
        handle.registration.reviewer,
      );
      if (resolved) {
        context.logger?.info("Approval reviewer approved a request", {
          ...logContext,
          event: "approval_reviewer.auto_approved",
          risk: approval.risk,
          reason: approval.reason.slice(0, MAX_LOGGED_REASON_LENGTH),
        });
        return;
      }
      // The user or another path answered first; show the verdict if the request is still open.
      publish({ status: "recommendation", mode: activeMode, verdict: outcome.verdict });
      return;
    }
    // Auto-review refuses a call that matches the user's own hard-deny rule, naming the rule (row 1819).
    const userRule =
      outcome.kind === "escalate" && outcome.cause === "hard_limit" && outcome.category === "user_rule"
        ? matchReviewerHardDeny(loaded.settings.rules?.hardDeny, request.toolName, request.input)
        : undefined;
    if ((outcome.kind === "deny" || userRule !== undefined) && activeMode === "auto_review") {
      const denial = approvalReviewerDenialSchema.parse(
        outcome.kind === "deny"
          ? { risk: outcome.verdict.risk, reason: outcome.verdict.reason }
          : {
              risk: "high",
              reason: `The call matches your hard-deny rule “${userRule}” for Auto mode. Do not retry it; use another approach or ask the user.`,
            },
      );
      if (context.v4Interactions.denyByReviewer(request.requestId, sessionId, denial, handle.registration.reviewer)) {
        void recordApprovalReviewerDenial(reader.path, {
          at: new Date().toISOString(),
          toolName: request.toolName,
          risk: denial.risk,
          reason: denial.reason.slice(0, 600),
          ...(requestSubject(request.input) ? { subject: requestSubject(request.input)!.slice(0, 200) } : {}),
          sessionId,
        });
        context.logger?.info("Auto-review refused a request", {
          ...logContext,
          event: "approval_reviewer.auto_denied",
          risk: denial.risk,
          reason: denial.reason.slice(0, MAX_LOGGED_REASON_LENGTH),
          paused: context.v4Interactions.isReviewerPaused(sessionId),
        });
        return;
      }
    }
    if (outcome.kind === "recommend" || outcome.kind === "approve" || outcome.kind === "deny") {
      publish({ status: "recommendation", mode: activeMode, verdict: outcome.verdict });
      context.logger?.info("Approval reviewer recommendation", {
        ...logContext,
        event: "approval_reviewer.recommendation",
        decision: outcome.verdict.decision,
        risk: outcome.verdict.risk,
      });
      return;
    }
    publish({
      status: "escalated",
      mode: activeMode,
      cause: outcome.cause,
      ...(outcome.category ? { category: outcome.category } : {}),
      ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
    });
    context.logger?.info("Approval reviewer escalated a request to the user", {
      ...logContext,
      event: "approval_reviewer.escalated",
      cause: outcome.cause,
      ...(outcome.category ? { category: outcome.category } : {}),
      ...(outcome.detail ? { detail: outcome.detail.slice(0, MAX_LOGGED_REASON_LENGTH) } : {}),
    });
  })().catch((error: unknown) => {
    context.logger?.warn("Approval reviewer failed; the user decides", {
      event: "approval_reviewer.failed",
      interactionId: request.requestId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  return handle;
}

async function publishReviewerState(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  state: ApprovalReviewerState,
): Promise<void> {
  const record = context.sessions.get(String(request.sessionId));
  if (!record) return;
  const payload: PermissionReviewerUpdatedPayload = {
    requestId: request.requestId,
    toolCallId: request.toolCallId,
    state,
  };
  const event: SessionEvent = {
    id: randomUUID() as EventId,
    sessionId: request.sessionId,
    ...(request.turnId ? { turnId: request.turnId } : {}),
    type: SessionEventType.PermissionReviewerUpdated,
    timestamp: new Date(),
    traceId: request.traceId,
    sequenceNumber: 0,
    payload,
  };
  try {
    await record.app.runtime.appendEvent(event, {
      ...record.traceContext,
      traceId: request.traceId,
      ...(request.turnId ? { turnId: request.turnId } : {}),
    });
  } catch (error) {
    context.logger?.warn("Approval reviewer state could not be published", {
      event: "approval_reviewer.publish_failed",
      interactionId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function rememberOutcome(
  sessionId: string,
  request: PermissionBrokerRequest,
  result: PermissionBrokerResult,
): void {
  const outcomes = recentOutcomesBySession.get(sessionId) ?? [];
  outcomes.push({
    toolName: request.toolName,
    ...(requestSubject(request.input) ? { subject: requestSubject(request.input)! } : {}),
    decision: result.decision === "deny" ? "deny" : "allow",
    decidedBy: result.reviewerApproval || result.reviewerDenial ? "reviewer" : "user",
  });
  while (outcomes.length > MAX_RECENT_OUTCOMES) outcomes.shift();
  recentOutcomesBySession.delete(sessionId);
  recentOutcomesBySession.set(sessionId, outcomes);
  while (recentOutcomesBySession.size > MAX_REMEMBERED_SESSIONS) {
    const oldest = recentOutcomesBySession.keys().next().value;
    if (oldest === undefined) break;
    recentOutcomesBySession.delete(oldest);
  }
}

function requestSubject(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "url", "app"]) {
    const value = record[key];
    // The whole subject is checked first and kept whole or replaced whole (a secret, or too long):
    // a part of a command never reaches a model (specs/approval-reviewer.md).
    if (typeof value === "string" && value.trim()) return recentSubjectForModel(value.trim());
  }
  return undefined;
}
