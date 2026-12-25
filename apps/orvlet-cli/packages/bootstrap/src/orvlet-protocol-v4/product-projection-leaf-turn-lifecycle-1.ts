import type { CanonicalUserIntentFact } from "./event-normalizer.js";
import { resolveConfigNoticeMode } from "./product-projection-leaf-config-helpers.js";
import { ProductProjectionRewindTargetsMethods } from "./product-projection-leaf-rewind-targets.js";
import { buildToolOutput } from "./projection-rows.js";
import {
  isPrivateShellCommandText,
  orvletBackgroundTaskNotificationToolUpdateStatus,
  parseOrvletBackgroundTaskNotificationText,
} from "@orvlet/shared";
import type {
  ConversationDelta,
  ToolCallRow,
  TurnHeaderRow,
  UserInputRow,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionTurnLifecycle1Methods extends ProductProjectionRewindTargetsMethods {

  protected override onTurnStarted(fact: CanonicalUserIntentFact): ConversationDelta[] {
    const event = fact.event;
    const runtimeTurnId = fact.runtimeTurnId;
    const turnId = fact.productTurnId;
    this.currentTurnId = runtimeTurnId;
    this.currentTurnStartedModelOnly = fact.visibility === "modelOnly";
    // New runtimeTurn: product turn It is to zero ( 1:1), Working Time Standards = This round starts.
    this.productTurnIdByRuntimeTurnId.delete(runtimeTurnId);
    if (turnId !== runtimeTurnId) this.productTurnIdByRuntimeTurnId.set(runtimeTurnId, turnId);
    this.runtimeTurnIdByProductTurnId.set(turnId, runtimeTurnId);
    this.productTurnSplitOrdinalByRuntimeTurnId.delete(runtimeTurnId);
    this.currentProductTurnStartedAtMs = this.ms(event);
    this.streamingTextRowId = null;
    this.streamingReasoningRowId = null;
    this.outputContinuationTextRowId = null;

    // background Agent of ToolCallResult Only launch ACK, Take the tools first
    // success; The child Agent The real end is only afterward model-only task-notification Open a new wheel.
    // V4 The past has not been tool-use-id Consuming this authority fact, therefore 429 The post card will be permanent completed.
    const deltas: ConversationDelta[] = this.applyBackgroundTaskNotification(fact);
    const sharedContextRef = fact.sharedContextRefs?.[0];
    if (
      sharedContextRef &&
      this.snapshot.sharedContextImport &&
      "contextId" in this.snapshot.sharedContextImport &&
      this.snapshot.sharedContextImport.contextId === sharedContextRef.context_id &&
      (this.snapshot.sharedContextImport.status === "pending" ||
        this.snapshot.sharedContextImport.status === "reserved")
    ) {
      const sharedContextImport = {
        ...this.snapshot.sharedContextImport,
        status: "attached" as const,
      };
      this.snapshot = { ...this.snapshot, sharedContextImport };
      deltas.push({ op: "state.updated", patch: { sharedContextImport } });
    }
    // marker Time: Only when
    // This round is actually used provider/model I’m not at the same time as the last round turnHeader before falling
    // modelChange marker. The ordinary first round silentInitial No, I’m not marker; explicit sourceLess The boundary
    // Create “is in use” marker. Thinking about the depth of change only updated config.thought, It is not a model identity change.
    // Bug Previous: The old reality now onModelSelected (When the change is down marker, Pre-heating meeting
    // A cut model will hang up above the first message [modelChange].
    const config = this.snapshot.config;
    const hasModel = config.provider !== "" && config.model !== "";
    if (hasModel && this.lastTurnModel.kind === "sourceLess") {
      deltas.push({
        op: "row.appended",
        row: {
          ...this.rowBase(
            event,
            turnId,
            `model-initial:${turnId}:${config.provider}/${config.model}`,
          ),
          kind: "timelineMarker",
          lane: "lightBoundary",
          marker: {
            type: "modelChange",
            toProvider: config.provider,
            toModel: config.model,
            toThought: config.thought,
          },
        },
      });
    } else if (hasModel && this.lastTurnModel.kind === "known") {
      // Model, reasoning level and collaboration mode notices (specs/conversation-actions.md).
      // A reasoning-level notice is only emitted when the model is unchanged; a mode notice only
      // when the previous turn's mode is known (baselines from older snapshots have none).
      const last = this.lastTurnModel;
      const effectiveMode = resolveConfigNoticeMode(config);
      const modelChanged = last.provider !== config.provider || last.model !== config.model;
      const thoughtChanged =
        !modelChanged && last.thought !== "" && config.thought !== "" && last.thought !== config.thought;
      const modeChanged = last.mode !== undefined && last.mode !== effectiveMode;
      if (modelChanged || thoughtChanged || modeChanged) {
        deltas.push({
          op: "row.appended",
          row: {
            ...this.rowBase(
              event,
              turnId,
              modelChanged
                ? `model-change:${turnId}:${last.provider}/${last.model}->${config.provider}/${config.model}`
                : `config-change:${turnId}:${last.thought}/${last.mode ?? ""}->${config.thought}/${effectiveMode}`,
            ),
            kind: "timelineMarker",
            // lane by the decision ( UI Not to be marker type It is self-released with the wording).
            lane: "lightBoundary",
            marker: {
              type: "modelChange",
              fromProvider: last.provider,
              fromModel: last.model,
              toProvider: config.provider,
              toModel: config.model,
              toThought: config.thought,
              ...(thoughtChanged ? { fromThought: last.thought } : {}),
              ...(modeChanged && last.mode !== undefined
                ? { fromMode: last.mode, toMode: effectiveMode }
                : {}),
            },
          },
        });
      }
    }
    if (hasModel) {
      this.lastTurnModel = {
        kind: "known",
        provider: config.provider,
        model: config.model,
        thought: config.thought,
        mode: resolveConfigNoticeMode(config),
      };
    }
    // A private `!!command` turn: every row of it is marked (specs/composer-context-references.md).
    if (fact.visibility === "visible" && isPrivateShellCommandText(fact.input, fact.attachments?.length ?? 0)) {
      this.privateShellTurnIds.add(turnId);
    }
    const headerBase = this.rowBase(event, turnId, turnId);
    const header: TurnHeaderRow = {
      ...headerBase,
      kind: "turnHeader",
      origin: fact.turnHeaderOrigin,
      executionKind: fact.executionKind,
      ...(fact.ai ? { ai: fact.ai } : {}),
      ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
      ...(fact.originMeta ? { originMeta: fact.originMeta } : {}),
      ...(fact.workflowLaunch ? { workflowLaunch: fact.workflowLaunch } : {}),
      state: "running",
      startedAt: headerBase.createdAt,
    };
    this.turnHeaderRowIdByTurnId.set(turnId, header.rowId);
    deltas.push({ op: "row.appended", row: header });

    // model-only The entrance ( goal continuation It is not visible userInput row.
    if (fact.visibility === "visible") {
      const rowBase = this.rowBase(event, turnId, fact.entityId);
      const rootSourceCommandId = fact.provenance?.sourceCommandId ?? fact.sourceCommandId;
      const attachments = fact.attachments?.map((attachment, index) => ({
        ...attachment,
        ref: attachment.ref ?? `turn-attachment/${rowBase.rowId}/${index}`,
      }));
      const row: UserInputRow = {
        ...rowBase,
        kind: "userInput",
        text: fact.input,
        origin: fact.origin,
        ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
        ...(rootSourceCommandId ? { rootSourceCommandId } : {}),
        ...(fact.clientId ? { clientId: fact.clientId } : {}),
        ...(fact.workflowLaunch ? { workflowLaunch: fact.workflowLaunch } : {}),
        ...(fact.epilogueStart === undefined ? {} : { epilogueStart: fact.epilogueStart }),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(isPrivateShellCommandText(fact.input, attachments?.length ?? 0) ? { privateShell: true as const } : {}),
      };
      // workspace checkpoint using user messageId for targetMessageId.
      // Normal TurnStarted Also registered userInput row The internal point, otherwise the document summary query
      // Only to find assistant messageId, The opening list will not find the wheel checkpoint.
      this.registerCanonicalUserRowTarget(
        row.rowId,
        fact.entityId,
        fact.transcriptMessageId
          ? {
              entityId: fact.entityId,
              productTurnId: fact.productTurnId,
              transcriptMessageId: fact.transcriptMessageId,
              coveredByStableCompact: false,
              intent: {
                kind: fact.intentKind,
                text: fact.intentText,
                ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
                ...(fact.clientId ? { clientId: fact.clientId } : {}),
                ...(fact.attachments ? { attachments: fact.attachments } : {}),
                ...(fact.queueItemId ? { queueItemId: fact.queueItemId } : {}),
                ...(fact.admissionSeq !== undefined ? { admissionSeq: fact.admissionSeq } : {}),
                ...(fact.admittedAt !== undefined ? { admittedAt: fact.admittedAt } : {}),
                ...(fact.requestedDelivery ? { requestedDelivery: fact.requestedDelivery } : {}),
                ...(fact.admittedDelivery ? { admittedDelivery: fact.admittedDelivery } : {}),
                ...(fact.fallbackReasonCode ? { fallbackReasonCode: fact.fallbackReasonCode } : {}),
                ...(fact.modelSelection ? { modelSelection: fact.modelSelection } : {}),
                ...(fact.mode ? { mode: fact.mode } : {}),
                ...(fact.planEnabled !== undefined ? { planEnabled: fact.planEnabled } : {}),
                ...(fact.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
                ...(fact.turnOrigin === "remote-bridge" ? { turnOrigin: "remote-bridge" as const } : {}),
                ...(fact.provenance ? { provenance: fact.provenance } : {}),
              },
            }
          : undefined,
      );
      deltas.push({
        op: "row.appended",
        row,
      });
    }

    if (fact.executionKind === "agent") {
      deltas.push({
        op: "state.updated",
        patch: this.controlPatch({
          phase: "running",
          sessionEnded: false,
          canStop: true,
          stopState: "stoppable",
          stopTargetKind: "assistant",
          activeWorks: [
            {
              kind: fact.origin === "goalContinuation" ? "goalContinuation" : "primaryTurn",
              ...(fact.foregroundExecutionId
                ? { foregroundExecutionId: fact.foregroundExecutionId }
                : {}),
              startedAt: this.ms(event),
            },
          ],
          // After the new round is accepted, the old mistake is no longer the current fact (with the old) reducer The same decision).
          lastError: null,
          apiRetry: null,
        }),
      });
    }
    // /goal The visible query using controlOnly turn established live the timeline identity,
    // But the real execution comes immediately after it goalContinuation. If the control wheel goes on running, Continuous linking
    // It will be a second short time activeWorks, Recovery projections may also occur in a counterfeit work life cycle.
    return deltas;
  }

  protected override applyBackgroundTaskNotification(fact: CanonicalUserIntentFact): ConversationDelta[] {
    const parsed = parseOrvletBackgroundTaskNotificationText(fact.input);
    if (!parsed) return [];
    const row = this.findToolRow(parsed.toolUseId);
    if (!row) return [];

    const notificationStatus = orvletBackgroundTaskNotificationToolUpdateStatus(
      parsed.notification.status,
    );
    const status: ToolCallRow["status"] =
      notificationStatus === "failed"
        ? "error"
        : notificationStatus === "stopped"
          ? "cancelled"
          : "success";
    const content =
      parsed.notification.result ?? parsed.notification.summary ?? parsed.notification.error;
    const next: ToolCallRow = {
      ...row,
      status,
      ...(content
        ? {
            output: buildToolOutput({ success: status === "success", content }, parsed.toolUseId),
          }
        : {}),
      endedAt: this.ms(fact.event),
    };
    if (status === "error") {
      next.error = {
        code: "fault.runtime.backgroundTaskFailed",
        message: parsed.notification.error ?? content ?? "Background task failed.",
      };
    } else {
      delete next.error;
    }
    return [{ op: "row.upserted", row: next }];
  }
}
