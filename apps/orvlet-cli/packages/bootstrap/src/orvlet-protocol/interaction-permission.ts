import { raceClientRequestWithV4Interaction } from "./interaction-response-race.js";
import { formatApprovalReviewerApprovalReason, formatApprovalReviewerDenialReason } from "@orvlet/shared/approval-reviewer";
import { startApprovalReview, type ApprovalReviewHandle } from "./approval-reviewer.js";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  APPROVAL_NOTE_MAX_CHARS,
  CREATE_WORKFLOW_TOOL_NAME,
  type PermissionBrokerRequest,
  type PermissionBrokerRequestOptions,
  type PermissionBrokerResult,
} from "@orvlet/contracts";
import {
  WORKFLOW_REFINE_PERMISSION_OPTION_ID,
  WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID,
  APPROVAL_SCOPE_CONTENT_KEY,
  ARTIFACT_REVIEW_TOOL_NAME,
  orvletPermissionResponseSchema,
  orvletProtocolMethods,
  type OrvletPermissionOption,
  type OrvletPermissionResponse,
} from "@orvlet/shared";
import type { V4InteractionAnswer } from "../orvlet-protocol-v4/interaction-registry.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import {
  BROWSER_SITE_ALWAYS_OPTION_KIND,
  BROWSER_SITE_PERMISSION_OPTION_KIND,
  browserSitePermissionOptionOrigin,
  buildProtocolPermissionOptions,
  buildSessionPermissionUpdates,
  EXTERNAL_DIRECTORY_TASK_OPTION_KIND,
  SESSION_ALLOW_PERMISSION_OPTION_KIND,
  toLegacyPermissionOptionsPolicy,
  buildPermissionDeniedContent,
  PERMISSION_DENIED_BY_USER_CONTENT,
} from "./permission-options.js";
import { withInteractionRequestRecovery, createInteractionRegistrationOptions } from "./interaction-request-recovery.js";

export const ACTION_DIGEST_CONTENT_KEY = "actionDigest";
const ACTION_DIGEST_ECHO_MISMATCH_REASON =
  "The approval was for a different action than this request; nothing ran. Ask again.";

export const FULL_ACCESS_GRANTED_REASON = "Full access granted";

export async function requestPermission(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  options?: PermissionBrokerRequestOptions,
): Promise<PermissionBrokerResult> {
  // Opt-in approval reviewer (specs/approval-reviewer.md): runs beside the prompt, never before it,
  // and can only resolve through the interaction registry registered below.
  const review = startApprovalReview(context, request, { signal: options?.signal });
  let result: PermissionBrokerResult | undefined;
  try {
    result = await requestPermissionAnswer(context, request, options, review);
    return result;
  } finally {
    review.settle(result);
  }
}

async function requestPermissionAnswer(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  options: PermissionBrokerRequestOptions | undefined,
  review: ApprovalReviewHandle,
): Promise<PermissionBrokerResult> {
  const permissionOptions = buildProtocolPermissionOptions(request);
  // v3 reverse RPC options list: a session without confirmation only receives a response on the v4 old table; the original wording is unknown).
  const legacyPermissionOptions = buildProtocolPermissionOptions({
    ...request,
    // The per-task browser site option is a v4-only choice; legacy clients keep their list.
    browserSiteOrigin: undefined,
    optionsPolicy: toLegacyPermissionOptionsPolicy(request.optionsPolicy),
  });
  const browserSiteOrigin = browserSitePermissionOptionOrigin(request);
  const response = await raceClientRequestWithV4Interaction(
    context,
    request.requestId,
    options?.signal,
    (signal) =>
      context.requestClient(
        orvletProtocolMethods.interactionRequestPermission,
        {
          input: request.input,
          reason: request.reason,
          requestId: request.requestId,
          riskLevel: request.riskLevel,
          sessionId: request.sessionId,
          ...(request.origin ? { origin: request.origin } : {}),
          options: legacyPermissionOptions,
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          turnId: request.turnId,
        },
        orvletPermissionResponseSchema,
        withInteractionRequestRecovery(options, signal),
      ),
    // v4 answer → OrvletPermissionResponse: optionId wording comes from the v4 reducer synthesis
    // allowOnce/allowAlways/deny (see product-projection onPermissionRequested).
    (answer) => {
      // A client that echoes an action digest must echo this request's; another one is a refusal.
      const echoed = answer.content?.[ACTION_DIGEST_CONTENT_KEY];
      if (request.actionDigest && echoed !== undefined && echoed !== request.actionDigest) {
        return { decision: "deny" as const, reason: ACTION_DIGEST_ECHO_MISMATCH_REASON };
      }
      const response = v4AnswerToPermissionResponse(
        // Asks from another agent keep the fixed rule (specs/tool-approvals.md).
        request.origin ? { ...answer, content: undefined } : answer,
        permissionOptions,
        request.toolName,
        browserSiteOrigin,
        request.workflowActorsFullAccessOffered === true && !request.origin,
      );
      // Only the task's own requests can be retried once after a Deny (specs/denied-action-retry.md).
      const { deniedByUser, ...rest } = response;
      const own = deniedByUser && !request.origin ? { ...rest, deniedByUser } : rest;
      if (own.decision === "deny" && answer.freeText?.trim()) {
        return { ...own, preserveReasonFormatting: true };
      }
      return attachApprovalNote(own, answer);
    },
    {
      ...createInteractionRegistrationOptions(request, "other"),
      ...review.registration,
      ...(!request.origin &&
      !request.optionsPolicy &&
      options?.claimResponse &&
      context.deps?.sessionStore?.commitPermissionFullAccess
        ? {
            fullAccess: async () => {
              if (!options.claimResponse!()) throw new Error("Permission response already settled");
              options.signal?.throwIfAborted();
              const record = context.sessions.get(String(request.sessionId));
              if (!record) throw new Error("Permission session unavailable");
              const eventId = await record.app.runtime.grantPermissionFullAccess(
                request.requestId,
                options.signal,
              );
              await context.v4Gateway?.waitForPermissionGrantCommit(
                String(request.sessionId),
                eventId,
              );
            },
          }
        : {}),
    },
  );
  return {
    ...response,
    ...(request.actionDigest && response.decision === "allow" ? { actionDigest: request.actionDigest } : {}),
    // Compatibility reason: legacy clients may ignore reason; ordinary user refusals still need to clarify to the model that the tool was not executed,
    // Otherwise, the core returns a generic `Permission denied for <tool>`, which cannot stop the attempt.
    ...(response.decision === "deny" && !response.reason?.trim()
      ? { reason: PERMISSION_DENIED_BY_USER_CONTENT }
      : {}),
    resolvedAt: new Date(),
  };
}

/**
 * v4 permission response: prioritize an exact optionId match against buildProtocolPermissionOptions.
 * For synthesized options (allow_project carries the permissionUpdates persistence rule, which must not be lost; the project-side
 * synthesized allowAlways is equivalent to allow_project). Unknown optionIds fall through to deny—permissions
 * are better refused than answered with unknown values.
 *
 * workflow refinement: the option is synthesized only for the v4 projection
 * and does not enter the legacy options list, so match it exactly first. Whether freeText is empty or not,
 * the CreateWorkflow tool fakes its optionId; they all fall under the same deny without carrying reasonSource—
 * the channel that promotes to the user message must be open only to real user entries.
 *
 * Browser site option (`allowSite`): the grant origin is `browserSiteOrigin`, computed from the
 * server-side request that built `permissionOptions`; nothing in the answer can supply or change
 * it. Without that origin the choice degrades to a single approval.
 */
export function v4AnswerToPermissionResponse(
  answer: V4InteractionAnswer,
  permissionOptions: OrvletPermissionOption[],
  toolName: string,
  browserSiteOrigin?: string,
  workflowActorsFullAccessOffered = false,
): OrvletPermissionResponse & {
  reasonSource?: PermissionBrokerResult["reasonSource"];
  sessionPermissionUpdates?: PermissionBrokerResult["sessionPermissionUpdates"];
  sessionBrowserSiteGrant?: PermissionBrokerResult["sessionBrowserSiteGrant"];
  browserSiteAlwaysAllow?: PermissionBrokerResult["browserSiteAlwaysAllow"];
  reviewerApproval?: PermissionBrokerResult["reviewerApproval"];
  reviewerDenial?: PermissionBrokerResult["reviewerDenial"];
  workflowActorsFullAccess?: true;
  approvalScope?: PermissionBrokerResult["approvalScope"];
  artifactReviewFeedback?: string;
  deniedByUser?: true;
} {
  if (answer.reviewerDenial && answer.optionId === "deny" && !answer.fullAccessGranted && !answer.reviewerApproval) {
    return {
      decision: "deny",
      reason: formatApprovalReviewerDenialReason(answer.reviewerDenial),
      reviewerDenial: answer.reviewerDenial,
    };
  }
  // Only V4InteractionRegistry.resolveByReviewer sets this (client answers are stripped). It is a
  // single allow: no permission updates, no session or site grant, never the Full access label.
  if (answer.reviewerApproval && answer.optionId === "allowOnce" && !answer.fullAccessGranted) {
    return {
      decision: "allow",
      reason: formatApprovalReviewerApprovalReason(answer.reviewerApproval),
      reviewerApproval: answer.reviewerApproval,
    };
  }
  const refineFeedback = answer.freeText?.trim();
  if (
    (toolName === CREATE_WORKFLOW_TOOL_NAME || toolName === AMEND_WORKFLOW_TOOL_NAME) &&
    answer.optionId === WORKFLOW_REFINE_PERMISSION_OPTION_ID &&
    refineFeedback
  ) {
    return {
      decision: "deny",
      reason: refineFeedback,
      reasonSource: "workflow_refine_feedback",
    };
  }
  // Full access for this run's workflow actors (specs/dynamic-workflows.md, "Permission mode"):
  // synthesized here, never from a client payload, and only for a request that offered it; any
  // other request answered with this id falls through to deny below.
  if (
    answer.optionId === WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID &&
    workflowActorsFullAccessOffered &&
    !answer.reviewerApproval &&
    (toolName === CREATE_WORKFLOW_TOOL_NAME || toolName === AMEND_WORKFLOW_TOOL_NAME)
  ) {
    return {
      decision: "allow",
      reason: "Approved; workflow agents may act without asking",
      workflowActorsFullAccess: true,
    };
  }
  // Artifact review (specs/review-feedback.md): typed text is "Request changes"; the file is
  // already written, so the text goes to the model as review feedback, not as a refusal.
  if (toolName === ARTIFACT_REVIEW_TOOL_NAME && refineFeedback && answer.optionId !== "allowOnce") {
    return { decision: "deny", reason: "Changes requested", artifactReviewFeedback: refineFeedback };
  }
  const exact = permissionOptions.find((option) => option.optionId === answer.optionId);
  if (exact) {
    if (exact.kind === "deny") {
      return { decision: "deny", reason: buildPermissionDeniedContent(answer.freeText), ...userDenial(answer) };
    }
    // Session exemption: session synthesis happens here, not inserted.
    // option.response—the wire format for orvletPermissionUpdateSchema is strict; extra fields on the old shape are dropped.
    if (exact.kind === SESSION_ALLOW_PERMISSION_OPTION_KIND) {
      return {
        ...exact.response,
        sessionPermissionUpdates: buildSessionPermissionUpdates(toolName),
      };
    }
    // "Allow <folder> for this task": the server-computed rules become in-memory grants only.
    if (exact.kind === EXTERNAL_DIRECTORY_TASK_OPTION_KIND) {
      const { permissionUpdates, ...response } = exact.response;
      return permissionUpdates?.length
        ? { ...response, sessionPermissionUpdates: permissionUpdates }
        : { decision: "allow", reason: "Approved once" };
    }
    if (exact.kind === BROWSER_SITE_ALWAYS_OPTION_KIND) {
      // The origin is the one the core computed for this request; the answer cannot supply or change it.
      return browserSiteOrigin
        ? { ...exact.response, browserSiteAlwaysAllow: { origin: browserSiteOrigin } }
        : { decision: "allow", reason: "Approved once" };
    }
    if (exact.kind === BROWSER_SITE_PERMISSION_OPTION_KIND) {
      return browserSiteOrigin
        ? { ...exact.response, sessionBrowserSiteGrant: { origin: browserSiteOrigin } }
        : { decision: "allow", reason: "Approved once" };
    }
    return exact.kind === "allow_always" ? withApprovalScope(exact.response, answer) : exact.response;
  }
  if (answer.optionId === "allowAlways") {
    const allowAlways = permissionOptions.find((option) => option.kind === "allow_always");
    if (allowAlways) {
      return withApprovalScope(allowAlways.response, answer);
    }
  }
  if (answer.optionId === "allowOnce") {
    // A committed Full access grant releases the pending call with the same broker semantics as a
    // single allow; only the recorded reason differs so logs and the transcript do not say "once".
    return answer.fullAccessGranted === true
      ? { decision: "allow", reason: FULL_ACCESS_GRANTED_REASON }
      : { decision: "allow", reason: "Approved once" };
  }
  // deny/rejectOnce/rejectAlways, unknown optionId, and no optionId all fall through to deny.
  return {
    decision: "deny",
    reason: buildPermissionDeniedContent(answer.freeText),
    ...(answer.optionId === "deny" ? userDenial(answer) : {}),
  };
}

/**
 * A note typed with an approval travels with the allow decision (specs/app-ui-refresh-2026-10.md §9).
 * Reviewer approvals and Full access grants are not the user typing a note, and a refusal keeps its
 * text as the reason instead.
 */
export function attachApprovalNote<T extends { decision: string }>(
  response: T,
  answer: Pick<V4InteractionAnswer, "freeText" | "reviewerApproval" | "fullAccessGranted">,
): T | (T & { approvalNote: string }) {
  const note = answer.freeText?.trim();
  return response.decision === "allow" && note && !answer.reviewerApproval && !answer.fullAccessGranted
    ? { ...response, approvalNote: note.slice(0, APPROVAL_NOTE_MAX_CHARS) }
    : response;
}

/**
 * The user chose Deny (specs/denied-action-retry.md): synthesized here from the answer's option,
 * never from a client field. The reviewer's refusals and Full access answers are not the user's Deny.
 */
function userDenial(answer: V4InteractionAnswer): { deniedByUser?: true } {
  return answer.reviewerDenial || answer.reviewerApproval || answer.fullAccessGranted ? {} : { deniedByUser: true };
}

/**
 * The edited pattern of an "Always allow in this project" answer (specs/tool-approvals.md,
 * "Editable approval scope"). Only the string is forwarded: the core validates it against its own
 * request and stores exactly that one rule, or nothing.
 */
function withApprovalScope(
  response: OrvletPermissionResponse,
  answer: V4InteractionAnswer,
): OrvletPermissionResponse & { approvalScope?: PermissionBrokerResult["approvalScope"] } {
  const scope = answer.content?.[APPROVAL_SCOPE_CONTENT_KEY];
  const ruleContent =
    typeof scope === "object" && scope !== null ? (scope as { ruleContent?: unknown }).ruleContent : undefined;
  return typeof ruleContent === "string" && ruleContent.length > 0 && response.decision === "allow"
    ? { ...response, approvalScope: { ruleContent } }
    : response;
}
