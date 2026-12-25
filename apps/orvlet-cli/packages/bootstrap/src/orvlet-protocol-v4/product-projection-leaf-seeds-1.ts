import { cloneSparseModelSelection, sameSparseModelSelection } from "./product-projection-leaf-config-helpers.js";
import { ProductProjectionEventsMethodContract } from "./product-projection-leaf-method-contract-events.js";
import type { SessionConfigSeed, SessionUsageSeed } from "./product-projection-leaf-types.js";
import {
  type ModelStreamingPayload,
  type SessionEvent,
  SessionEventType,
} from "@orvlet/contracts";
import { ORVLET_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionSeeds1Methods extends ProductProjectionEventsMethodContract {

  /** Only for publisher Growth estimates; return null The candidate has to go to a precise examination. */
  override establishedStreamingAppend(event: SessionEvent): string | null {
    if (event.type !== SessionEventType.ModelStreaming || !this.isRunning()) return null;
    const payload = event.payload as ModelStreamingPayload;
    if (payload.kind === "text_delta" && this.streamingTextRowId !== null) return payload.delta;
    if (payload.kind === "reasoning_delta" && this.streamingReasoningRowId !== null) {
      return payload.delta;
    }
    if (
      payload.kind === "tool_input_delta" &&
      this.toolRowIdByCallId.has(String(payload.toolCallId))
    ) {
      const state = this.fileToolInputPreviewByCallId.get(String(payload.toolCallId));
      if (state) {
        if (
          state.lastPublishedAt !== null &&
          this.ms(event) - state.lastPublishedAt <
            ORVLET_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS
        ) {
          return "";
        }
        // The upper scale estimate must include the accumulated in the window suffix; Only the present delta You will underestimate the next wire snapshot.
        return `${state.pendingAppend}${payload.delta}`;
      }
      return payload.delta;
    }
    return null;
  }

  /**
   * config The seed is injected.
   *
   * The initial photo config Written dead provider/model +
   * mode="build", while ModelSelected only when switchModelConfig after the supplementation, SessionCreated intentionally
   * No, I’m not delta — runtime real value (start default model)/the project is sustainable mode/history session last selected)
   * It can not be imagined. consequences:① The new session model selector displays empty;② The project is sustainable mode=yolo when UI Showing
   * build, point of yolo in fate handler the same value no-op (judgment is runtime the true value, UI never can be shrinked —
   * It was broken.” revision No change ⇔ There is no change in state.” CAS not a variable.
   *
   * Why is it so: seeds are changed snapshot.config, no, I’m not delta, not increased revision/seq —
   * draft"Invisible delta"The judgment is not damaged; the block that the incident has touched is over (re-order)
   * After the seed, the log value is priority) ensurePublisher / hydration Repeat the call.
   */
  override seedConfig(seed: SessionConfigSeed): void {
    const config = { ...this.snapshot.config };
    let changed = false;
    if (!this.configModelTouchedByEvent) {
      if (
        Object.hasOwn(seed, "modelSelection") &&
        !sameSparseModelSelection(config.modelSelection, seed.modelSelection)
      ) {
        // A restored empty selection also has explicit meaning; do not replace it merely because falsy Keep the old choice in historical events.
        config.modelSelection = seed.modelSelection
          ? cloneSparseModelSelection(seed.modelSelection)
          : undefined;
        changed = true;
      }
      if (seed.provider !== undefined && config.provider !== seed.provider) {
        config.provider = seed.provider;
        changed = true;
      }
      if (seed.model !== undefined && config.model !== seed.model) {
        config.model = seed.model;
        changed = true;
      }
      if (seed.thought !== undefined && config.thought !== seed.thought) {
        config.thought = seed.thought;
        changed = true;
      }
    }
    const seedThoughtLevels = seed.thoughtLevels;
    if (
      !this.configThoughtLevelsTouchedByEvent &&
      seedThoughtLevels !== undefined &&
      (config.thoughtLevels.length !== seedThoughtLevels.length ||
        config.thoughtLevels.some((value, index) => value !== seedThoughtLevels[index]))
    ) {
      config.thoughtLevels = [...seedThoughtLevels];
      changed = true;
    }
    if (!this.configModeTouchedByEvent && seed.mode && config.mode !== seed.mode) {
      config.mode = seed.mode;
      changed = true;
    }
    if (
      !this.configModeTouchedByEvent &&
      seed.planEnabled !== undefined &&
      config.planEnabled !== seed.planEnabled
    ) {
      config.planEnabled = seed.planEnabled;
      changed = true;
    }
    // The runtime keeps its last grant ID after later mode changes; seed it only while the
    // effective mode is still Full access, otherwise it is a stale marker.
    if (!config.permissionGrant && seed.permissionGrant && config.mode === "yolo") {
      config.permissionGrant = seed.permissionGrant;
      changed = true;
    }
    if (
      seed.agentProfile &&
      (config.agentProfile?.id !== seed.agentProfile.id ||
        config.agentProfile?.name !== seed.agentProfile.name ||
        JSON.stringify(config.agentProfile?.generationDefaults ?? null) !==
          JSON.stringify(seed.agentProfile.generationDefaults ?? null))
    ) {
      config.agentProfile = { ...seed.agentProfile };
      changed = true;
    }
    if (
      seed.permissionProfile &&
      (config.permissionProfile?.id !== seed.permissionProfile.id ||
        config.permissionProfile?.name !== seed.permissionProfile.name)
    ) {
      config.permissionProfile = { ...seed.permissionProfile };
      changed = true;
    }
    if (seed.subagentDelegation && config.subagentDelegation !== seed.subagentDelegation) { config.subagentDelegation = seed.subagentDelegation; changed = true; }
    if (seed.turnBriefs && !this.configTurnBriefsTouchedByEvent) { config.turnBriefs = { ...seed.turnBriefs }; changed = true; }
    if (!this.configFastModeTouchedByEvent) {
      const selection = seed.serviceTierSelection ??
        (seed.fastMode === undefined ? undefined : seed.fastMode ? "priority" : "inherit");
      if (selection !== undefined) {
        if (config.serviceTierSelection !== selection || config.fastMode !== (selection === "priority")) {
          config.serviceTierSelection = selection;
          config.fastMode = selection === "priority";
          changed = true;
        }
      }
    }
    if (!this.configTaskMemoryTouchedByEvent && seed.taskMemory !== undefined) {
      const next = seed.taskMemory ?? undefined;
      if (config.taskMemory?.enabled !== next?.enabled) {
        if (next) config.taskMemory = { enabled: next.enabled };
        else delete config.taskMemory;
        changed = true;
      }
    }
    if (
      seed.externalAgent &&
      (config.externalAgent?.id !== seed.externalAgent.id ||
        config.externalAgent?.executionRole !== seed.externalAgent.executionRole ||
        config.externalAgent?.worktree?.path !== seed.externalAgent.worktree?.path ||
        config.externalAgent?.idleCompactionMode !== seed.externalAgent.idleCompactionMode ||
        config.externalAgent?.lastPromptAt !== seed.externalAgent.lastPromptAt ||
        config.externalAgent?.lastTurnEndedAt !== seed.externalAgent.lastTurnEndedAt ||
        config.externalAgent?.compactionHandledForPromptAt !== seed.externalAgent.compactionHandledForPromptAt)
    ) {
      config.externalAgent = {
        id: seed.externalAgent.id,
        ...(seed.externalAgent.executionRole ? { executionRole: seed.externalAgent.executionRole } : {}),
        title: seed.externalAgent.title,
        ...(seed.externalAgent.worktree ? { worktree: { ...seed.externalAgent.worktree } } : {}),
        ...(seed.externalAgent.idleCompactionMode
          ? { idleCompactionMode: seed.externalAgent.idleCompactionMode }
          : {}),
        ...(seed.externalAgent.lastPromptAt ? { lastPromptAt: seed.externalAgent.lastPromptAt } : {}),
        ...(seed.externalAgent.lastTurnEndedAt ? { lastTurnEndedAt: seed.externalAgent.lastTurnEndedAt } : {}),
        ...(seed.externalAgent.compactionHandledForPromptAt
          ? { compactionHandledForPromptAt: seed.externalAgent.compactionHandledForPromptAt }
          : {}),
      };
      changed = true;
    }
    if (!this.configAdvisorTouchedByEvent && seed.advisorModel !== undefined) {
      const next = seed.advisorModel ?? undefined;
      if (
        config.advisorModel?.providerId !== next?.providerId ||
        config.advisorModel?.modelId !== next?.modelId
      ) {
        if (next) config.advisorModel = { providerId: next.providerId, modelId: next.modelId };
        else delete config.advisorModel;
        changed = true;
      }
    }
    if (!this.configTaskRoutingTouchedByEvent && seed.taskRouting !== undefined) {
      const next = seed.taskRouting ?? undefined;
      if (JSON.stringify(config.taskRouting) !== JSON.stringify(next)) {
        if (next) config.taskRouting = structuredClone(next);
        else delete config.taskRouting;
        changed = true;
      }
    }
    if (changed) {
      this.snapshot = { ...this.snapshot, config };
    }
  }

  /**
   * Interrupted turn of a cold-hydrated session (specs/interrupted-turns.md): derived by the owning
   * agent from the stored transcript. Like the other seeds it emits no delta; hydration resyncs.
   */
  override seedInterruption(interruption: ConversationSnapshot["interruption"]): void {
    this.snapshot = { ...this.snapshot, interruption: interruption ?? null };
  }

  /** Imported-conversation sync that needs review; absent clears it (specs/imported-agent-chat-sync-v153-row-1395.md). */
  override seedImportSync(importSync: ConversationSnapshot["importSync"]): void {
    const { importSync: _previous, ...rest } = this.snapshot;
    this.snapshot = importSync ? { ...rest, importSync } : rest;
  }

  /**
   * Imports the source of the shared contextread-only feed.
   *
   * shared_context is provider-only message, It should not be materialized as a user bubble; the source label passes
   * snapshot additive The field is down, for Desktop Shows a persistent hint after opening a new session. This field
   * Not belonging conversation rows, Not to increase revision/seq, Avoid false dialogue.
   */
  override seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void {
    const title = source?.title.trim();
    if (!title) return;
    if (
      this.snapshot.sharedContextImport?.title === title &&
      (source as { contextId?: string }).contextId ===
        (this.snapshot.sharedContextImport as { contextId?: string }).contextId &&
      (source as { status?: string }).status ===
        (this.snapshot.sharedContextImport as { status?: string }).status
    ) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      sharedContextImport: {
        ...source,
        title,
      },
    };
  }

  override seedUsage(seed: SessionUsageSeed): void {
    const current = this.snapshot.usage;
    const currentContextWindow = current.contextWindow;
    if (currentContextWindow) {
      this.contextWindowState.usedTokens = currentContextWindow.usedTokens;
    }
    // Unknown capacity also has internal dose facts; late recovery seeds cannot cover the real ModelComplete/Compact The water level.
    if (this.contextWindowState.usedTokens > 0) {
      return;
    }
    const seededContextWindow = seed.contextWindow;
    if (!Number.isFinite(seededContextWindow.usedTokens) || seededContextWindow.usedTokens <= 0) {
      return;
    }
    const cumulative = {
      inputTokens: seed.cumulative?.inputTokens ?? current.cumulative.inputTokens,
      outputTokens: seed.cumulative?.outputTokens ?? current.cumulative.outputTokens,
      cacheReadTokens: seed.cumulative?.cacheReadTokens ?? current.cumulative.cacheReadTokens,
      cacheWriteTokens: seed.cumulative?.cacheWriteTokens ?? current.cumulative.cacheWriteTokens,
    };
    if (this.contextWindowState.touchedByEvent) {
      // Similar types of guard: clear ModelSelected.contextWindow (Included null)The authority of the journal,
      // hydration seed It can only be repaired more accurately token The fact is not covered maxTokens or re-show null.
      this.contextWindowState.usedTokens = seededContextWindow.usedTokens;
      this.snapshot = {
        ...this.snapshot,
        usage: {
          contextWindow: currentContextWindow
            ? {
                ...currentContextWindow,
                usedTokens: seededContextWindow.usedTokens,
              }
            : null,
          cumulative,
        },
      };
      return;
    }
    if (
      seededContextWindow.maxTokens !== null &&
      (!Number.isFinite(seededContextWindow.maxTokens) || seededContextWindow.maxTokens <= 0)
    ) {
      return;
    }

    // The synthetic history of events only occupies zero-consumption; seeds fill real water level, unknown capacity does not prevent internal retention token.
    this.contextWindowState.usedTokens = seededContextWindow.usedTokens;
    this.contextWindowState.maxTokens = seededContextWindow.maxTokens;
    this.snapshot = {
      ...this.snapshot,
      usage: {
        contextWindow:
          seededContextWindow.maxTokens === null
            ? null
            : { ...seededContextWindow, maxTokens: seededContextWindow.maxTokens },
        cumulative,
      },
    };
  }
}
