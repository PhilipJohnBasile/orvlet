import {
  BROWSER_SITE_ALWAYS_OPTION_KIND,
  BROWSER_SITE_PERMISSION_OPTION_KIND,
  EXTERNAL_DIRECTORY_TASK_OPTION_KIND,
  SESSION_ALLOW_PERMISSION_OPTION_KIND,
  buildProtocolPermissionOptions,
} from "../permission-options.js";
import {
  createExitPlanModeApprovalQuestion,
  isAskUserQuestionToolName,
  isExitPlanModeToolName,
  readAskUserQuestionPayloadQuestions,
  toProtocolToolCallDisplay,
} from "./product-projection-leaf-interaction-helpers.js";
import { ProductProjectionToolEventsMethods } from "./product-projection-leaf-tool-events.js";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  AskUserQuestionInputSchema,
  CoreErrorType,
  CREATE_WORKFLOW_TOOL_NAME,
  type DeniedActionRetryAdmittedPayload,
  type PermissionDeniedPayload,
  type PermissionRequestedPayload,
  type PermissionResolvedPayload,
  type PermissionReviewerUpdatedPayload,
  type SessionEvent,
} from "@orvlet/contracts";
import { WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID, WORKFLOW_REFINE_PERMISSION_OPTION_ID } from "@orvlet/shared";
import {
  ACP_ELICITATION_TOOL_NAME,
  MCP_ELICITATION_TOOL_NAME,
  mcpElicitationFormSchema,
  mcpElicitationUrlSchema,
} from "@orvlet/shared/mcp-elicitation";
import {
  type ConversationDelta,
  PERMISSION_FULL_ACCESS_OPTION_ID,
  type PendingInteraction,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionPermissionEventsMethods extends ProductProjectionToolEventsMethods {

  // ── Authority Interaction (blocking interaction) → The state)──

  protected override onPermissionRequested(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionRequestedPayload;
    const toolCallId = String(payload.toolCallId);
    const interactionId = payload.requestId ?? `perm-${toolCallId}`;
    const interaction = this.createPendingInteractionFromPermissionEvent(
      event,
      payload,
      toolCallId,
      interactionId,
    );
    const deltas: ConversationDelta[] = [];
    const row = this.findToolRow(toolCallId);
    if (row) {
      deltas.push({
        op: "row.upserted",
        row: {
          ...row,
          status: "pendingApproval",
          approvalInteractionId: interactionId,
        },
      });
    }
    deltas.push({
      op: "state.updated",
      patch: {
        pendingInteractions: [...(payload.toolName === ACP_ELICITATION_TOOL_NAME ? this.snapshot.pendingInteractions.filter((item) => item.interactionId !== interactionId) : this.snapshot.pendingInteractions), interaction],
      },
    });
    return deltas;
  }

  protected override createPendingInteractionFromPermissionEvent(
    event: SessionEvent,
    payload: PermissionRequestedPayload,
    toolCallId: string,
    interactionId: string,
  ): PendingInteraction {
    if (payload.toolName === MCP_ELICITATION_TOOL_NAME || payload.toolName === ACP_ELICITATION_TOOL_NAME) {
      // MCP and ACP form and URL requests (specs/mcp-elicitation.md, specs/external-agents.md) are
      // answered only in the dedicated desktop interaction; no free text, options, reviewer, or
      // auto-resolution. The payload shapes are shared; `source` labels the requester.
      const requestInput = typeof payload.input === "object" && payload.input !== null ? (payload.input as Record<string, unknown>) : {};
      const form = mcpElicitationFormSchema.safeParse(
        requestInput.mcpElicitation,
      );
      const urlRequest = mcpElicitationUrlSchema.safeParse(requestInput.mcpElicitationUrl);
      const validForm = form.success && !urlRequest.success;
      const validUrl = urlRequest.success && !form.success;
      return {
        interactionId,
        kind: "userInput",
        anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
        createdAt: this.ms(event),
        payload: {
          kind: "userInput",
          prompt: payload.reason,
          freeText: false,
          toolCallId,
          toolName: payload.toolName,
          traceId: event.traceId,
          ...(validForm ? { mcpElicitation: form.data } : {}),
          ...(validUrl ? { mcpElicitationUrl: urlRequest.data } : {}),
          ...(payload.origin ? { origin: payload.origin } : {}),
        },
      };
    }
    if (isAskUserQuestionToolName(payload.toolName)) {
      // A standalone text question uses the same interaction ID as an option form.
      const parsed = AskUserQuestionInputSchema.safeParse(payload.input);
      const first = parsed.success ? parsed.data.questions[0] : undefined;
      const textQuestion = first?.freeText ? first.question : undefined;
      return {
        interactionId,
        kind: "userInput",
        anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
        createdAt: this.ms(event),
        payload: {
          kind: "userInput",
          prompt: textQuestion ?? payload.reason,
          freeText: true,
          toolCallId,
          toolName: payload.toolName,
          traceId: event.traceId,
          input: payload.input,
          schema: {
            toolName: payload.toolName,
            ...(typeof (payload.input as { a2ui?: unknown } | null)?.a2ui === "string"
              ? { a2ui: (payload.input as { a2ui: string }).a2ui }
              : {}),
          },
          ...(textQuestion ? {} : { questions: readAskUserQuestionPayloadQuestions(payload.input) }),
          ...(payload.origin ? { origin: payload.origin } : {}),
        },
      };
    }
    if (isExitPlanModeToolName(payload.toolName)) {
      // ExitPlanMode Recycled userInput/elicitation Recognition of the transit transportation plan;
      // Normal permission payload not expressed approve/custom feedback The business meaning.
      return {
        interactionId,
        kind: "userInput",
        anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
        createdAt: this.ms(event),
        payload: {
          kind: "userInput",
          prompt: payload.reason,
          freeText: true,
          toolCallId,
          toolName: payload.toolName,
          traceId: event.traceId,
          input: payload.input,
          schema: { interaction: "plan_approval", toolName: payload.toolName },
          questions: [createExitPlanModeApprovalQuestion(payload.reason)],
          ...(payload.origin ? { origin: payload.origin } : {}),
        },
      };
    }
    const askDisplay = toProtocolToolCallDisplay(payload.display);
    return {
      interactionId,
      kind: "permission",
      anchorRowId: this.toolRowIdByCallId.get(toolCallId) ?? null,
      createdAt: this.ms(event),
      payload: {
        kind: "permission",
        toolCallId,
        toolName: payload.toolName,
        summary: payload.reason,
        detail: payload.input,
        ...(payload.actionDigest ? { actionDigest: payload.actionDigest } : {}),
        // An external agent only receives allow or reject (specs/external-agents.md).
        freeText: payload.feedbackSupported !== false,
        ...(payload.fullAccessSupported === true && !payload.origin && !payload.optionsPolicy
          ? {
              fullAccessOption: {
                optionId: PERMISSION_FULL_ACCESS_OPTION_ID,
                label: "Full access",
                kind: "custom" as const,
                response: { decision: "deny" as const, reason: "Full access requires V4 approval" },
              },
            }
          : {}),
        ...(payload.origin ? { origin: payload.origin } : {}),
        ...(askDisplay ? { display: askDisplay } : {}),
        options: [
          ...buildProtocolPermissionOptions({
            input: payload.input,
            suggestedPermissionUpdates: payload.suggestedPermissionUpdates,
            ...(payload.optionsPolicy ? { optionsPolicy: payload.optionsPolicy } : {}),
            ...(payload.browserSiteOrigin ? { browserSiteOrigin: payload.browserSiteOrigin } : {}),
            ...(payload.origin ? { origin: payload.origin } : {}),
            toolName: payload.toolName,
          }).map((option) => ({
            optionId:
              option.kind === "allow_once"
                ? "allowOnce"
                : option.kind === "allow_always"
                  ? "allowAlways"
                  : option.optionId,
            label: option.name,
            // Session exempt kind Viewed in closed collection allowAlways (Setting the place / Style and always allow and the
            // optionId as originally allowSession — broker and in its exactness, GUI rely on name and localized.
            kind:
              option.kind === "allow_once"
                ? ("allowOnce" as const)
                : option.kind === "allow_always" ||
                    option.kind === SESSION_ALLOW_PERMISSION_OPTION_KIND ||
                    option.kind === EXTERNAL_DIRECTORY_TASK_OPTION_KIND ||
                    option.kind === BROWSER_SITE_PERMISSION_OPTION_KIND ||
                    option.kind === BROWSER_SITE_ALWAYS_OPTION_KIND
                  ? ("allowAlways" as const)
                  : ("deny" as const),
            response: option.response,
          })),
          // workflow Refine only when v4 and putting ( legacy The list of options does not deliberately include, see session-mapper The note).
          // static response is normal deny: Anyone who does not know
          // optionId The consumer (no) freeText The response) is degraded to refusal, feedback upgrades only occur
          // interaction-broker Yes freeText in the special judgment.
          ...(payload.toolName === CREATE_WORKFLOW_TOOL_NAME ||
          payload.toolName === AMEND_WORKFLOW_TOOL_NAME
            ? [
                {
                  optionId: WORKFLOW_REFINE_PERMISSION_OPTION_ID,
                  label: "Refine",
                  kind: "custom" as const,
                  response: { decision: "deny" as const, reason: "Denied" },
                },
              ]
            : []),
          // Full access for this run's workflow actors (specs/dynamic-workflows.md, "Permission
          // mode"): only when the core offered it (the task is in Full access). The desktop shows it
          // as an unchecked checkbox; the broker maps the answer, never this static response.
          ...((payload.toolName === CREATE_WORKFLOW_TOOL_NAME ||
            payload.toolName === AMEND_WORKFLOW_TOOL_NAME) &&
          payload.workflowActorsFullAccessOffered === true &&
          !payload.origin
            ? [
                {
                  optionId: WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID,
                  label: "Let workflow agents act without asking (Full access)",
                  kind: "custom" as const,
                  response: { decision: "deny" as const, reason: "Denied" },
                },
              ]
            : []),
        ],
      },
    };
  }

  protected override onPermissionResolved(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionResolvedPayload;
    // A declined MCP elicitation does not stop the MCP tool call that asked it (specs/mcp-elicitation.md).
    const mcpElicitation = this.snapshot.pendingInteractions.some(
      (item) =>
        item.interactionId === payload.requestId &&
        item.payload.kind === "userInput" &&
        (item.payload.toolName === MCP_ELICITATION_TOOL_NAME ||
          item.payload.toolName === ACP_ELICITATION_TOOL_NAME),
    );
    const deltas = this.settlePermission(
      String(payload.toolCallId),
      payload.decision === "deny" && !mcpElicitation ? "cancelled" : "running",
      payload.decision === "allow" && payload.reviewerApproval
        ? {
            ...payload.reviewerApproval,
            ...(payload.requestId ? { interactionId: payload.requestId } : {}),
          }
        : undefined,
      payload.decision === "deny" && payload.reviewerDenial
        ? { ...payload.reviewerDenial, ...(payload.requestId ? { interactionId: payload.requestId } : {}) }
        : undefined,
    );
    // The user's own Deny may be retried once while this run owns the task
    // (specs/denied-action-retry.md); the event is live-only, so hydrated rows offer nothing.
    if (payload.decision !== "deny" || payload.deniedByUser !== true || !payload.retryActionDigest) return deltas;
    const userDenied = { retryActionDigest: payload.retryActionDigest };
    return deltas.map((delta) =>
      delta.op === "row.upserted" && delta.row.kind === "toolCall" ? { ...delta, row: { ...delta.row, userDenied } } : delta,
    );
  }

  /** One retry of a denied call was admitted; the row no longer offers one. */
  protected override onDeniedActionRetryAdmitted(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as DeniedActionRetryAdmittedPayload;
    const row = this.findToolRow(String(payload.toolCallId));
    if (!row) return [];
    return [{ op: "row.upserted", row: { ...row, userDenied: { retriedAs: payload.retryToolCallId } } }];
  }

  /** Approval reviewer state (specs/approval-reviewer.md); dropped once the request settled. */
  protected override onPermissionReviewerUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionReviewerUpdatedPayload;
    let changed = false;
    const pendingInteractions = this.snapshot.pendingInteractions.map((interaction) => {
      if (
        interaction.interactionId !== payload.requestId ||
        interaction.payload.kind !== "permission"
      ) {
        return interaction;
      }
      changed = true;
      return { ...interaction, reviewer: payload.state };
    });
    return changed ? [{ op: "state.updated", patch: { pendingInteractions } }] : [];
  }

  protected override onPermissionDenied(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as PermissionDeniedPayload;
    // A call a rule, the mode, a tool-call review or the shell policy refused never runs and gets no
    // tool result event: the row settles here, as denied with its reason (specs/approval-reviewer.md,
    // "Shell policy"), instead of a silent stop with no output.
    return this.settlePermission(String(payload.toolCallId), "error").map((delta) =>
      delta.op === "row.upserted" && delta.row.kind === "toolCall"
        ? {
            ...delta,
            row: {
              ...delta.row,
              error: {
                code: CoreErrorType.PermissionDenied,
                message: payload.reason?.trim() || `Permission denied for ${payload.toolName}.`,
              },
              endedAt: this.ms(event),
            },
          }
        : delta,
    );
  }
}
