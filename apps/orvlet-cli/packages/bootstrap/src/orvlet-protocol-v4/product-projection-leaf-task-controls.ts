import { ProductProjectionHookAdmissionMethods } from "./product-projection-leaf-hook-admission.js";
import type {
  AdvisorModelChangedPayload,
  AgentProfileDefaultsChangedPayload,
  SessionEvent,
  TaskMemoryChangedPayload,
  TranscriptSaveChangedPayload,
  TurnInterruptionChangedPayload,
  UserInputAutoResolutionUpdatedPayload,
} from "@orvlet/contracts";
import type { ConversationDelta, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { TurnBriefChanged } from "@orvlet/shared/turn-briefs";


export abstract class ProductProjectionTaskControlsMethods extends ProductProjectionHookAdmissionMethods {

  /** specs/interrupted-turns.md: the agent's detection result, or null after Resume/Discard. */
  protected override onTurnInterruptionChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnInterruptionChangedPayload;
    const interruption = payload.interruption
      ? {
          anchorMessageId: payload.interruption.anchorMessageId,
          reason: payload.interruption.reason,
          interruptedAt: payload.interruption.interruptedAt,
          unknownToolCalls: payload.interruption.unknownToolCalls.slice(0, 20).map((call) => ({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            ...(call.title ? { title: call.title } : {}),
            ...(call.outputTail ? { outputTail: call.outputTail.slice(-4000) } : {}),
          })),
          pendingModelStep: payload.interruption.pendingModelStep,
          // Why the turn stopped, in the reporter's words (row 3107). Display text only.
          ...(payload.interruption.failureDetail
            ? { failureDetail: payload.interruption.failureDetail.slice(0, 500) }
            : {}),
          ...(payload.interruption.backgroundCommands?.length
            ? {
                backgroundCommands: payload.interruption.backgroundCommands.slice(0, 20).map((call) => ({
                  toolCallId: call.toolCallId,
                  ...(call.title ? { title: call.title } : {}),
                  ...(call.state ? { state: call.state } : {}),
                  ...(call.outputTail ? { outputTail: call.outputTail.slice(-4000) } : {}),
                })),
              }
            : {}),
          ...(payload.interruption.files
            ? {
                files: {
                  ...payload.interruption.files,
                  changedPaths: payload.interruption.files.changedPaths.slice(0, 50),
                },
              }
            : {}),
          // The terminal receipt also on live detection, not only after a cold reopen
          // (specs/interrupted-terminal-scrollback-v153-row-1230.md).
          ...(payload.interruption.terminals?.tabs.length
            ? {
                terminals: {
                  capturedAt: payload.interruption.terminals.capturedAt,
                  tabs: payload.interruption.terminals.tabs.slice(0, 4).map((tab) => ({
                    terminalId: tab.terminalId.slice(0, 64),
                    label: tab.label.slice(0, 120),
                    outputTail: tab.outputTail.slice(-4000),
                    truncated: tab.truncated,
                  })),
                },
              }
            : {}),
        }
      : null;
    if (interruption === null && this.snapshot.interruption === null) return [];
    return [{ op: "state.updated", patch: { interruption } }];
  }

  /** specs/transcript-save-warning.md: sticky; the runtime publishes each transition once. */
  protected override onTranscriptSaveChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TranscriptSaveChangedPayload;
    const transcriptSave = {
      state: payload.state,
      since: payload.since,
      ...(payload.reason ? { reason: payload.reason.slice(0, 300) } : {}),
    };
    return [{ op: "state.updated", patch: { transcriptSave } }];
  }

  protected override onTurnBriefChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnBriefChanged;
    const deltas: ConversationDelta[] = [];
    if (payload.preferences) {
      this.configTurnBriefsTouchedByEvent = true;
      deltas.push({ op: "state.updated", patch: { config: { ...this.snapshot.config, turnBriefs: payload.preferences } } });
    }
    const brief = payload.brief;
    if (!brief) return deltas;
    const anchorRow = this.snapshot.rows.window.find((row) => {
      const messageId = this.messageIdByRowId.get(row.rowId);
      return messageId === brief.endMessageId || messageId === brief.startMessageId;
    });
    const headerId = this.turnHeaderRowIdByTurnId.get(anchorRow?.turnId ?? brief.startMessageId)
      ?? this.turnHeaderRowIdByTurnId.get(brief.turnId);
    const header = headerId === undefined ? undefined : this.findRow(headerId);
    if (header?.kind === "turnHeader" && header.state !== "running") {
      const prior = header.brief;
      if (!prior || brief.startedAt > prior.startedAt || (brief.attemptId === prior.attemptId && brief.updatedAt >= prior.updatedAt)) {
        deltas.push({ op: "row.upserted", row: { ...header, brief } });
      }
    }
    return deltas;
  }

  /** specs/instruction-controls.md: the task's memory switch changed. */
  protected override onTaskMemoryChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TaskMemoryChangedPayload;
    this.configTaskMemoryTouchedByEvent = true;
    if (this.snapshot.config.taskMemory?.enabled === payload.enabled) return [];
    const config = { ...this.snapshot.config, taskMemory: { enabled: payload.enabled } };
    return [{ op: "state.updated", patch: { config } }];
  }

  /** specs/agent-profiles.md: the task profile's generation defaults were refreshed from the saved profile. */
  protected override onAgentProfileDefaultsChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as AgentProfileDefaultsChangedPayload;
    const current = this.snapshot.config.agentProfile;
    if (!current) return [];
    if (JSON.stringify(current.generationDefaults ?? null) === JSON.stringify(payload.generationDefaults ?? null)) return [];
    const { generationDefaults: _old, ...rest } = current;
    const agentProfile = payload.generationDefaults ? { ...rest, generationDefaults: payload.generationDefaults } : rest;
    return [{ op: "state.updated", patch: { config: { ...this.snapshot.config, agentProfile } } }];
  }

  /** specs/advisor-model.md: the task's advisor choice changed. */
  protected override onAdvisorModelChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as AdvisorModelChangedPayload;
    this.configAdvisorTouchedByEvent = true;
    const config = { ...this.snapshot.config };
    if (payload.modelSelection) {
      config.advisorModel = {
        providerId: payload.modelSelection.providerId,
        modelId: payload.modelSelection.modelId,
      };
    } else {
      delete config.advisorModel;
    }
    return [{ op: "state.updated", patch: { config } }];
  }

  protected override onUserInputAutoResolutionUpdated(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as UserInputAutoResolutionUpdatedPayload;
    let changed = false;
    const pendingInteractions = this.snapshot.pendingInteractions.map((interaction) => {
      if (
        interaction.interactionId !== payload.interactionId ||
        interaction.payload.kind !== "userInput"
      ) {
        return interaction;
      }
      changed = true;
      return {
        ...interaction,
        autoResolution: payload.autoResolution,
      };
    });
    return changed ? [{ op: "state.updated", patch: { pendingInteractions } }] : [];
  }

  protected override settlePermission(
    toolCallId: string,
    status: ToolCallRow["status"],
    reviewerApproval?: ToolCallRow["reviewerApproval"],
    reviewerDenial?: ToolCallRow["reviewerDenial"],
  ): ConversationDelta[] {
    const deltas: ConversationDelta[] = [];
    const row = this.findToolRow(toolCallId);
    if (row) {
      const next: ToolCallRow = {
        ...row,
        status,
        ...(reviewerApproval ? { reviewerApproval } : {}),
        ...(reviewerDenial ? { reviewerDenial } : {}),
      };
      delete next.approvalInteractionId;
      deltas.push({ op: "row.upserted", row: next });
    }
    const remaining = this.snapshot.pendingInteractions.filter(
      (item) =>
        !(
          (item.payload.kind === "permission" || item.payload.kind === "userInput") &&
          item.payload.toolCallId === toolCallId
        ),
    );
    if (remaining.length !== this.snapshot.pendingInteractions.length) {
      deltas.push({
        op: "state.updated",
        patch: { pendingInteractions: remaining },
      });
    }
    return deltas;
  }
}
