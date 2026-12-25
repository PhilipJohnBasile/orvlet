import { positiveInteger } from "./product-projection-leaf-activity-helpers.js";
import { cloneSparseModelSelection, sameSparseModelSelection } from "./product-projection-leaf-config-helpers.js";
import { ProductProjectionConfigurationEventsMethods } from "./product-projection-leaf-configuration-events.js";
import { HYDRATION_TRACE_ID } from "./projection-state.js";
import { accumulateTurnCost } from "./turn-cost.js";
import { accumulateTurnPerformance, accumulateTurnPrivacy } from "./turn-performance.js";
import {
  type ModelCompletePayload,
  type ModelSelectedPayload,
  type ModelUsage,
  type SessionEvent,
  getModelUsageContextTokens,
} from "@orvlet/contracts";
import type { ConversationDelta } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionModelUsageMethods extends ProductProjectionConfigurationEventsMethods {

  protected override onModelSelected(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelSelectedPayload;
    // Bug The reason: take fresh child Identity remains pending side state After atomic projections clone/adopt
    // Repeat the field in real time marker It will disappear. obviously null Direct re-use model line expressions ∅→X,
    // Public projections are no longer identified Subagent Identity; follow-up only updated config, Not covering the previous round of actual model.
    if (payload.previousModelSelection === null) {
      this.lastTurnModel = { kind: "sourceLess" };
    }
    const prev = this.snapshot.config;
    const provider = payload.modelSelection.providerId;
    const model = payload.modelSelection.modelId;
    const thought =
      payload.effectiveReasoningLevel ?? payload.modelSelection.options?.reasoningLevel ?? "";
    const modelSelection = cloneSparseModelSelection(payload.modelSelection);
    const thoughtLevels = payload.supportedThoughtLevels
      ? [...payload.supportedThoughtLevels]
      : prev.thoughtLevels;
    const contextWindow =
      payload.contextWindow === null
        ? null
        : payload.contextWindow !== undefined
          ? positiveInteger(payload.contextWindow, 0) || undefined
          : undefined;
    // Bug Reason: Old events only updated config, runtime With a new model, history usage of maxTokens
    // Stay on the source model until the next time ModelComplete The window belongs to the already applied model capacity,
    // must be in the same ModelSelected submitted in; usedTokens It remains historical facts.
    if (contextWindow !== undefined) {
      this.contextWindowState.touchedByEvent = true;
      this.contextWindowState.maxTokens =
        contextWindow !== null && contextWindow > 0 ? contextWindow : null;
    }
    const previousContextWindow = this.snapshot.usage.contextWindow;
    if (previousContextWindow) {
      this.contextWindowState.usedTokens = previousContextWindow.usedTokens;
    }
    const contextWindowChanged =
      contextWindow !== undefined &&
      (contextWindow === null
        ? previousContextWindow !== null
        : previousContextWindow === null || previousContextWindow.maxTokens !== contextWindow);
    // After the log event touched the model selection, the seed is no longer covered (equivalent) return It is also touched).
    // Cold recovery is synthetic ModelSelected (HYDRATION_TRACE_ID)Exception: it is only from message facts
    // Historical rebuilding modelChange marker Use, not authorized choice of action; after reinstallation seedConfig
    // Still to runtime The real value ( resume Written last time/Proposal form) is accepted.
    if (String(event.traceId) !== HYDRATION_TRACE_ID) {
      this.configModelTouchedByEvent = true;
      if (payload.supportedThoughtLevels !== undefined) {
        this.configThoughtLevelsTouchedByEvent = true;
      }
    }
    // The event is only updated config, Not in the choice modelChange
    // marker — the change is the intention marker return to onTurnStarted “the difference from the previous round.”
    // The judgment (see his note and Bug the background).
    // The user's context limit (row 2624): an event that carries the field sets or clears it; older events leave it.
    const nextContextLimit =
      payload.contextLimit === undefined ? prev.contextLimit : (payload.contextLimit ?? undefined);
    const contextLimitChanged = nextContextLimit !== prev.contextLimit;
    const configChanged = contextLimitChanged || !(
      prev.provider === provider &&
      prev.model === model &&
      sameSparseModelSelection(prev.modelSelection, modelSelection) &&
      prev.thought === thought &&
      prev.thoughtLevels.length === thoughtLevels.length &&
      prev.thoughtLevels.every((value, index) => value === thoughtLevels[index])
    );
    const modelTransition =
      payload.origin === "registryFallback" &&
      payload.previousModelSelection != null &&
      (payload.previousModelSelection.providerId !== provider ||
        payload.previousModelSelection.modelId !== model)
        ? {
            eventId: String(event.id),
            origin: payload.origin,
            from: {
              provider: payload.previousModelSelection.providerId,
              model: payload.previousModelSelection.modelId,
            },
            to: { provider, model },
          }
        : undefined;
    if (!configChanged && !contextWindowChanged && modelTransition === undefined) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: {
          ...(configChanged
            ? {
                config: (() => {
                  const { contextLimit: _previousLimit, ...rest } = prev;
                  return {
                    ...rest,
                    modelSelection,
                    provider,
                    model,
                    thought,
                    thoughtLevels,
                    ...(nextContextLimit !== undefined ? { contextLimit: nextContextLimit } : {}),
                  };
                })(),
              }
            : {}),
          // Bug Reasons: Only Projects config They will be lost by registry fallback The source of the “success”,
          // renderer Unable to automatically restore and display safe areas/History Change. keep events ID with the identity,
          // Specifically toast Still only by client in real time online delivery The boundary is triggered.
          ...(modelTransition ? { modelTransition } : {}),
          ...(contextWindowChanged
            ? {
                usage: {
                  ...this.snapshot.usage,
                  // Bug The reason: null is registry To remove the authoritarian event of the obvious window, it must be empty all of the
                  // usage.contextWindow; The lack of fields only retains the old event compatibility.
                  contextWindow:
                    contextWindow === null
                      ? null
                      : previousContextWindow
                        ? {
                            ...previousContextWindow,
                            maxTokens: contextWindow,
                            // The threshold belonged to the old window; the next reply reports the new one.
                            autoCompactThresholdTokens:
                              previousContextWindow.maxTokens === contextWindow
                                ? previousContextWindow.autoCompactThresholdTokens
                                : null,
                          }
                        : {
                            usedTokens: this.contextWindowState.usedTokens,
                            maxTokens: contextWindow,
                            autoCompactThresholdTokens: null,
                          },
                },
              }
            : {}),
        },
      },
    ];
  }

  protected override onModelComplete(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as ModelCompletePayload;
    // with the old reducer Same decision: only the main session will be covered context The water level.
    const isMainTurn =
      payload.querySource !== undefined
        ? payload.querySource === "main_turn"
        : payload.stopReason !== "tool_internal";
    // A title or verification request finishing must not end the main request's first-token wait.
    const retryClearDeltas = this.acceptsActiveModelEvent(event)
      ? this.setModelActivity({ apiRetry: null, ...(isMainTurn ? { modelWait: null } : {}) })
      : [];
    if (isMainTurn) this.outputContinuationTextRowId = null;
    if (
      isMainTurn &&
      payload.stopReason?.trim().toLowerCase() === "length" &&
      payload.toolCallCount === 0
    ) {
      const lastVisibleRow = this.snapshot.rows.window.at(-1);
      if (
        lastVisibleRow?.kind === "assistantText" &&
        lastVisibleRow.turnId === this.turnIdOf(event) &&
        lastVisibleRow.state === "complete"
      ) {
        this.outputContinuationTextRowId = lastVisibleRow.rowId;
      }
    }
    // subagent ModelComplete of usage Still not the main session level, but it’s carrying
    // fileChanges is child session own workspace Indeed, it is necessary to be independent child turn header.
    const supportsFileChangeSummary = isMainTurn || payload.querySource === "subagent";
    const deltas: ConversationDelta[] = [];
    const hasFileChangeSummary = Boolean(
      supportsFileChangeSummary && payload.fileChanges && payload.fileChanges.files > 0,
    );
    if (hasFileChangeSummary || isMainTurn) {
      const turnId = this.turnIdOf(event);
      const headerRowId = this.turnHeaderRowIdByTurnId.get(turnId);
      const headerRow = headerRowId !== undefined ? this.findRow(headerRowId) : undefined;
      if (headerRow?.kind === "turnHeader") {
        deltas.push({
          op: "row.upserted",
          row: {
            ...headerRow,
            ...(hasFileChangeSummary && payload.fileChanges
              ? {
                  fileChanges: {
                    additions: payload.fileChanges.additions,
                    deletions: payload.fileChanges.deletions,
                    files: payload.fileChanges.files,
                    state: "active" as const,
                    ...(payload.fileChanges.shell ? { shell: payload.fileChanges.shell.status } : {}),
                    ...(payload.fileChanges.items.some((item) => item.origin === "shell")
                      ? { shellFiles: payload.fileChanges.items.filter((item) => item.origin === "shell").length }
                      : {}),
                  },
                }
              : {}),
            // Local model speed for the turn footer (specs/provider-neutral-models.md).
            ...(isMainTurn
              ? { performance: accumulateTurnPerformance(headerRow.performance, payload) }
              : {}),
            // Turn cost for the footer (specs/model-cost-and-budgets.md).
            ...(isMainTurn && payload.cost
              ? { cost: accumulateTurnCost(headerRow.cost, payload) }
              : {}),
            // Redactions of the privacy filter for the footer shield (specs/privacy-filter.md).
            ...(payload.privacyRedactions?.placeholders.length || payload.privacyRedactions?.neural
              ? { privacy: accumulateTurnPrivacy(headerRow.privacy, payload) }
              : {}),
          },
        });
      }
    }
    // A background agent's own turns (query source "subagent", emitted in the child session) add to
    // that session's cumulative tokens while it runs, so the Background tasks pane can show them
    // before the agent finishes (specs/background-tasks.md). When the event carries the window (the
    // runtime sends it for the subagent's own turns), the child session's context meter shows the
    // request size and the agent's own automatic compaction threshold (specs/agent-profiles.md).
    if (!isMainTurn && payload.querySource === "subagent" && payload.usage) {
      const usage = payload.usage as ModelUsage;
      const cumulative = this.snapshot.usage.cumulative;
      const subagentWindow = positiveInteger(payload.contextWindow ?? 0, 0) || undefined;
      const subagentUsed = getModelUsageContextTokens(usage) ?? 0;
      deltas.push({
        op: "state.updated",
        patch: {
          usage: {
            contextWindow:
              subagentWindow !== undefined && subagentUsed > 0
                ? {
                    usedTokens: subagentUsed,
                    maxTokens: subagentWindow,
                    autoCompactThresholdTokens:
                      positiveInteger(payload.autoCompactThresholdTokens ?? 0, 0) ||
                      (this.snapshot.usage.contextWindow?.autoCompactThresholdTokens ?? null),
                  }
                : this.snapshot.usage.contextWindow,
            cumulative: {
              inputTokens: cumulative.inputTokens + (usage.inputTokens ?? 0),
              outputTokens: cumulative.outputTokens + (usage.outputTokens ?? 0),
              cacheReadTokens: cumulative.cacheReadTokens + (usage.cacheReadTokens ?? 0),
              cacheWriteTokens: cumulative.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
            },
          },
        },
      });
    }
    if (!isMainTurn) return [...deltas, ...retryClearDeltas];
    const usage = payload.usage as ModelUsage;
    const usedTokens = getModelUsageContextTokens(usage) ?? 0;
    this.contextWindowState.usedTokens = usedTokens;
    const maxTokens = payload.contextWindow ?? this.contextWindowState.maxTokens;
    const cumulative = this.snapshot.usage.cumulative;
    deltas.push({
      op: "state.updated",
      patch: {
        usage: {
          // Bug The reason: registry When the window is cleared, there is no contextWindow of ModelComplete
          // The past will be used 0 Reconstruction of objects, destroying unknown capacity. token Continue to update in side state and accumulated values.
          contextWindow:
            maxTokens === null
              ? null
              : {
                  usedTokens,
                  maxTokens,
                  // The runtime reports the threshold its auto-compact decision uses
                  // (specs/session-info-panel.md, specs/agent-profiles.md); older events keep the
                  // previous value.
                  autoCompactThresholdTokens:
                    positiveInteger(payload.autoCompactThresholdTokens ?? 0, 0) ||
                    (payload.contextUsageDetail
                      ? payload.contextUsageDetail.autoCompactThresholdTokens
                      : (this.snapshot.usage.contextWindow?.autoCompactThresholdTokens ?? null)),
                  ...(payload.cacheHit ? { cache: payload.cacheHit } : {}),
                  ...(payload.contextUsageBreakdown && payload.contextUsageBreakdown.length > 0
                    ? { breakdown: payload.contextUsageBreakdown }
                    : {}),
                  ...(payload.contextUsageDetail ? { detail: payload.contextUsageDetail } : {}),
                },
          cumulative: {
            inputTokens: cumulative.inputTokens + (usage.inputTokens ?? 0),
            outputTokens: cumulative.outputTokens + (usage.outputTokens ?? 0),
            cacheReadTokens: cumulative.cacheReadTokens + (usage.cacheReadTokens ?? 0),
            cacheWriteTokens: cumulative.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
          },
        },
      },
    });
    // ModelComplete is missing network completed The success of the incident is at the end, not to allow the re-examination suggests hanging.
    deltas.push(...retryClearDeltas);
    return deltas;
  }
}
