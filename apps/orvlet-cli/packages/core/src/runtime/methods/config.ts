import type {
  CollaborationMode,
  ExecutionShellSelection,
  Model,
  ModelSelection,
  ModelToolContract,
  PermissionBrokerRequest,
  ProjectId,
  SessionEvent,
  SessionEventSink,
  SessionEventStorePort,
  SessionId,
  SessionProjection,
  TraceContext,
  ToolExecutor,
  ToolRegistry,
  ContextBuilder,
} from "../deps.js";
import {
  ASK_ADVISOR_TOOL_NAME,
  HookEventName,
  RESPOND_TO_COORDINATOR_TOOL_NAME,
  SessionEventType,
  SUBMIT_OUTPUT_TOOL_NAME,
} from "@orvlet/contracts";
import { startRuntimeEventHook } from "./hooks-runtime-events.js";
import {
  COMPUTER_USE_TOOL_NAMES,
  prefersApplyPatch,
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  autoCompactStrategySchema,
  autoCompactThresholdPercentSchema,
  type AutoCompactStrategy,
} from "@orvlet/shared";
import { usesBashOnlyToolProfile, usesCodingAgentToolProfile, usesHashlineEdits } from "@orvlet/shared/model-config";
import { mirrorSubagentToolEvent } from "../../subagent/tool-event-mirror.js";
import { isInspectablePermissionBroker, projectIdFromDirectory } from "../helpers/index.js";
import {
  deriveChildClientPorts,
  type ChildClientPortsContext,
  type ClientFacingPorts,
} from "../helpers/child-client-ports.js";
import type { AgentRuntimeConfig, ActiveTurnInfo } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { cloneModelSelection } from "../model-selection.js";
import {
  applyRuntimeExecutionState,
  readRuntimeExecutionState,
  readRuntimePermissionMode,
} from "../execution-state.js";

import { orderProviderVisibleToolContracts } from "../../tool/provider-visible-order.js";
import { selectPromptProfileTools } from "../../tool/prompt-profile-tools.js";
import { resolveRuntimePromptProfile } from "../helpers/prompt-profile.js";
import { unattendedModeRaiseRefusal } from "../unattended-mode-latch.js";
import { applyRuntimeToolSearch } from "../helpers/tool-search.js";
import { projectToolModelContract } from "../../tool/model-contract.js";
import { rebuildContextPrefix } from "./context-refresh.js";
import { filterEmbeddedSearchRuntimeVisibleTools } from "./embedded-search-branch.js";
import { applyRuntimePhoneControl, filterPhoneLocalVisibleTools } from "./phone-control.js";
import {
  getSessionShellSelection as readSessionShellSelection,
  initializeSessionShellEnvironmentIfNeeded as initializeSessionShellEnvironment,
  type SessionShellEnvironmentCandidate,
} from "./session-shell-environment.js";

export async function setExecutionState(
  this: AgentRuntimeInternal,
  input: { mode?: string; planEnabled?: boolean },
  traceContext?: TraceContext,
): Promise<void> {
  await applyRuntimeExecutionState(this, input, { source: "command", traceContext });
}

export function updateConfig(
  this: AgentRuntimeInternal,
  patch: Pick<AgentRuntimeConfig, "mode" | "planEnabled" | "language" | "outputStyle" | "phoneControl" | "rewindEnabled" | "modelAnomalyGuard"> & {
    compactEnabled?: boolean;
  },
): void {
  // Phone control granted, changed or ended while the runtime is open (row 1706).
  if ("phoneControl" in patch) applyRuntimePhoneControl(this, patch.phoneControl);
  // Live configuration keys (specs/client-protocol-extensions.md, row 1925): read at use, so a
  // running session follows a config write without a restart.
  if (patch.compactEnabled !== undefined) {
    this.config.compact = { ...this.config.compact, enabled: patch.compactEnabled };
  }
  if (patch.rewindEnabled !== undefined) this.config.rewindEnabled = patch.rewindEnabled;
  if (patch.modelAnomalyGuard !== undefined) this.config.modelAnomalyGuard = { ...this.config.modelAnomalyGuard, ...patch.modelAnomalyGuard };
  if (patch.mode !== undefined || patch.planEnabled !== undefined) {
    const previous = resolveExecutionState(this.config);
    // YOLO latch (row #3453): a live update cannot raise an unattended turn to Full access.
    const latched = unattendedModeRaiseRefusal(this, previous.mode, patch.mode);
    if (latched) this.logger?.warn?.(latched, { event: "runtime.unattended_mode_latch.config_kept", module: "core.runtime" });
    const next = resolveExecutionState(latched ? { ...patch, mode: previous.mode } : patch, previous);
    Object.assign(this.config, next);
    if (previous.planEnabled !== next.planEnabled)
      this.needsPlanModeExitReminder = !next.planEnabled;
  }
  if (patch.language !== undefined) {
    this.config.language = patch.language;
    if (!this.activeTurn) {
      rebuildContextPrefix(this);
    }
  }
  if ("outputStyle" in patch) {
    this.config.outputStyle = patch.outputStyle;
    if (!this.activeTurn) {
      rebuildContextPrefix(this);
    }
  }
}

export function initializeSessionShellEnvironmentIfNeeded(
  this: AgentRuntimeInternal,
  selection: SessionShellEnvironmentCandidate,
): boolean {
  return initializeSessionShellEnvironment(this, selection);
}

export function setAutoCompactThresholdPercent(this: AgentRuntimeInternal, percent: number): void {
  this.config.compact = {
    ...this.config.compact,
    thresholdPercentOverride: autoCompactThresholdPercentSchema.parse(percent),
  };
}

export function setAutoCompactStrategy(this: AgentRuntimeInternal, strategy: AutoCompactStrategy): void {
  this.config.compact = {
    ...this.config.compact,
    strategy: autoCompactStrategySchema.parse(strategy),
  };
}

/** `null` turns the attached-file budget off (specs/model-context-compaction.md). */
export function setAttachmentTokenBudget(this: AgentRuntimeInternal, budget: number | null): void {
  const next = { ...this.config.compact };
  if (budget === null) delete next.attachmentTokenBudget;
  else next.attachmentTokenBudget = attachmentTokenBudgetSchema.parse(budget);
  this.config.compact = next;
}

/** `null` restores the default hand-over budget (specs/multi-ai-chat.md, "Handoff selection"). */
export function setContextHandoffMaxChars(this: AgentRuntimeInternal, chars: number | null): void {
  const next = { ...this.config.compact };
  if (chars === null) delete next.handoffMaxChars;
  else next.handoffMaxChars = contextHandoffMaxCharsSchema.parse(chars);
  this.config.compact = next;
}

export function getSessionShellSelection(
  this: AgentRuntimeInternal,
): ExecutionShellSelection | undefined {
  return readSessionShellSelection(this);
}

export function getMode(this: AgentRuntimeInternal): CollaborationMode {
  return readRuntimePermissionMode(this);
}

export function getPlanEnabled(this: AgentRuntimeInternal): boolean {
  return readRuntimeExecutionState(this).planEnabled;
}

export function getSessionModelSelection(this: AgentRuntimeInternal): ModelSelection | undefined {
  return this.sessionModelSelection && cloneModelSelection(this.sessionModelSelection);
}

export function setSessionModelSelection(
  this: AgentRuntimeInternal,
  selection: ModelSelection | undefined,
): void {
  // Recovery/Configuration upgrades can remove failed options; unlinked options should not be borrowed by default models and do not affect the running options' Active Model.
  this.sessionModelSelection = selection && cloneModelSelection(selection);
}

export function getProjectId(this: AgentRuntimeInternal): ProjectId {
  // Bash cd changes the implementation cwd, but project identity does not move with the tool cwd.
  return projectIdFromDirectory(this.workspaceRoot);
}

export function setWorkingDirectory(this: AgentRuntimeInternal, cwd: string): void {
  // The persistence of Bash cwd should only affect the current runtime Session; it cannot change workspace identity.
  const previous = this.workingDirectory;
  this.workingDirectory = cwd;
  // CwdChanged hooks (specs/hooks.md, "Runtime events"): observe only, never awaited.
  if (previous !== cwd) {
    void startRuntimeEventHook(this, { hookEventName: HookEventName.CwdChanged, oldCwd: previous, newCwd: cwd });
  }
}

export async function ensureSessionPersistedForExternalActivity(
  this: AgentRuntimeInternal,
  input: string,
  options?: { traceContext?: TraceContext },
): Promise<void> {
  await this.ensureSessionPersisted(input, options?.traceContext ?? this.rootTraceContext);
}

export function getActiveTurnInfo(this: AgentRuntimeInternal): ActiveTurnInfo | undefined {
  const activeTurn = this.activeTurn;
  if (!activeTurn) return undefined;
  return {
    kind: activeTurn.kind,
    ...(activeTurn.inputId === undefined ? {} : { inputId: activeTurn.inputId }),
    queueLength: activeTurn.pendingInputs.length,
    steerable: activeTurn.steerable,
    turnId: activeTurn.turnId,
  };
}

export function getTools(this: AgentRuntimeInternal, model?: Model): ModelToolContract[] {
  if (this.cachedTools === null) {
    this.cachedTools = filterRuntimeVisibleTools.call(this, this.registry.toContracts());
  }
  const projected = this.cachedTools
    .filter((tool) => tool.name !== "WebSearch" || shouldExposeWebSearch.call(this, model))
    // ImageSearch needs a backend that can search images (specs/image-search.md).
    .filter((tool) => tool.name !== "ImageSearch" || shouldExposeImageSearch.call(this, model))
    // AskAdvisor only while the task has an advisor model (specs/advisor-model.md).
    .filter((tool) => tool.name !== ASK_ADVISOR_TOOL_NAME || Boolean(this.config.advisorModel))
    // submit_output only on turns that carry a caller-supplied outputSchema (specs/typed-turn-outputs.md).
    .filter((tool) => tool.name !== SUBMIT_OUTPUT_TOOL_NAME || Boolean(this.activeTurnOutput?.schema))
    // A model without image input never gets the screenshot tool (specs/computer-use.md).
    .filter(
      (tool) =>
        tool.name !== COMPUTER_USE_TOOL_NAMES.screenshot ||
        model?.properties.inputFormat.supportsImage === true,
    )
    .map((tool) =>
      projectToolModelContract(tool, this.registry.get(tool.name), {
        model,
      }),
    );
  const profile = resolveRuntimePromptProfile(this, model);
  // The owner's explicit tool list survives prompt-size narrowing (specs/agent-profiles.md).
  // An inherited full-set ceiling materialized for a subagent is not an explicit profile tool list.
  const named =
    this.config.toolAllowlist?.length &&
    !this.config.toolAllowlist.includes("*") &&
    this.config.toolAllowlistInherited !== true
      ? new Set(this.config.toolAllowlist)
      : undefined;
  const effectiveToolProfile =
    profile ??
    (!named &&
    model?.properties.contextWindow !== undefined &&
    Number.isFinite(model.properties.contextWindow) &&
    model.properties.contextWindow > 0 &&
    model.properties.contextWindow <= 16_384
      ? "minimal"
      : undefined);
  const selected = selectPromptProfileTools(projected, {
    ...(named ? { explicitTools: named } : {}),
    profile: effectiveToolProfile,
    planEnabled: readRuntimeExecutionState(this).planEnabled,
    // A model whose declaration names the native apply_patch tool or its grammar form is offered
    // ApplyPatch whatever its id (specs/model-capability-lifecycle.md "Tools on the wire").
    offerApplyPatch:
      model !== undefined &&
      (prefersApplyPatch(String(model.modelId)) ||
        model.properties.requestControls?.nativeTools?.includes("apply_patch") === true ||
        model.properties.requestControls?.customTools === true),
    offerHashlineEdit: usesHashlineEdits(model?.properties),
    codingAgentToolProfile: usesCodingAgentToolProfile(model?.properties),
    bashOnlyToolProfile: usesBashOnlyToolProfile(model?.properties),
    ...(model?.properties.contextWindow ? { contextWindow: model.properties.contextWindow } : {}),
  });
  // When the active turn requests structured output, never let a prompt profile strip submit_output.
  if (
    this.activeTurnOutput?.schema &&
    !selected.some((tool) => tool.name === SUBMIT_OUTPUT_TOOL_NAME)
  ) {
    const submitOutputContract = projected.find((tool) => tool.name === SUBMIT_OUTPUT_TOOL_NAME);
    if (submitOutputContract) selected.push(submitOutputContract);
  }
  // Keep the subagent coordinator reply tool even if small-window minimal narrowing runs.
  if (
    this.config.taskType === "subagent_child" &&
    !selected.some((tool) => tool.name === RESPOND_TO_COORDINATOR_TOOL_NAME)
  ) {
    const coordinatorContract = projected.find((tool) => tool.name === RESPOND_TO_COORDINATOR_TOOL_NAME);
    if (coordinatorContract) selected.push(coordinatorContract);
  }
  // Many connected MCP tools are deferred behind ToolSearch (specs/provider-neutral-models.md).
  // Always-loaded MCP tools skip the search within their budget (specs/mcp-always-loaded-tools.md).
  const alwaysLoad = new Set(
    selected.filter((tool) => this.registry.get(tool.name)?.metadata.alwaysLoad === true).map((tool) => tool.name),
  );
  // Where the whole tool set is offered (Full, and subagents, workflow actors and custom-prompt
  // sessions, which have no profile), the specialised built-in families are deferred the same way.
  // A fork child therefore defers exactly what its parent did, so the parent's tools stay its prefix.
  // Tools the owner named explicitly are never deferred: ToolSearch may not even be offered.
  return applyRuntimeToolSearch(
    this,
    selected,
    projected,
    model,
    alwaysLoad.size > 0 ? alwaysLoad : undefined,
    effectiveToolProfile !== "compact" &&
      effectiveToolProfile !== "minimal" &&
      !usesCodingAgentToolProfile(model?.properties) &&
      !usesBashOnlyToolProfile(model?.properties) &&
      !named,
  );
}

export function invalidateToolCache(this: AgentRuntimeInternal): void {
  this.cachedTools = null;
}

export function getToolRegistry(this: AgentRuntimeInternal): ToolRegistry {
  return this.registry;
}

export function getToolExecutor(this: AgentRuntimeInternal): ToolExecutor {
  return this.executor;
}

export function subscribeEvents(this: AgentRuntimeInternal, sink: SessionEventSink): () => void {
  this.eventSinks.add(sink);
  return () => {
    this.eventSinks.delete(sink);
  };
}

/**
 * External runtime seam (a) delivers the host runtime Session Events store.
 *
 * In particular, the external child runtime (bootstrap of dwf actor / legacy script workflow) must share with the parent
 * runtime the same store; otherwise sub-session events land only in a private store property that no one can read, and v4's
 * `loadPersistedEvents(childSessionId)` is empty—the transcript remains permanently empty. The child's events remain under its own
 * sessionId; two sessions in the same store do not overwrite one another (see `subagent.ts:280`'s
 * `eventStore: this.eventStore` convention).
 */
export function getSessionEventStore(this: AgentRuntimeInternal): SessionEventStorePort {
  return this.eventStore;
}

/**
 * External runtime seam II: send the sub-session's original events to the host runtime's external sink collection.
 *
 * Identical to `subagent.ts:338`'s `notifyEventSinks(event, {...trace, sessionId: childSessionId})`
 * Complete consistency: preserve sessionId (the protocol rotates it to the corresponding detached live session), notify, do not append.
 *
 * The child runtime must make this call to its `deps.eventSink` during **construction**:
 * `ensureSessionPersistedForExternalActivity` writes SessionTitleUpdated with sequenceNumber 1,
 * while the v4 network continuously advances seq—subscriptions attached after construction start from seq 2 and wait forever; they will never receive seq 1.
 */
export async function notifyExternalChildSessionEvent(
  this: AgentRuntimeInternal,
  input: {
    childSessionId: SessionId;
    event: SessionEvent;
    traceContext?: TraceContext;
    interactionOrigin?: ChildClientPortsContext;
  },
): Promise<void> {
  // Notify, never append: the child runtime already records this event under its own sessionId,
  // Appending again through the parent runtime would make the same event appear twice in the shared store.
  await this.notifyEventSinks(input.event, {
    ...(input.traceContext ?? this.rootTraceContext),
    sessionId: input.childSessionId,
  });
  // A workflow actor's approval requests are answered in the parent task, like a subagent's
  // (specs/dynamic-workflows.md, "Permission mode"): only the permission events are mirrored, so
  // the actor's tool rows stay in the workflow view.
  if (!input.interactionOrigin || !isChildInteractionEvent(input.event)) return;
  const mirrored = mirrorSubagentToolEvent(input.event, {
    ...input.interactionOrigin,
    background: false,
    parentSessionId: this.sessionId,
  });
  if (!mirrored) return;
  await this.notifyEventSinks(mirrored, {
    ...(input.traceContext ?? this.rootTraceContext),
    sessionId: this.sessionId,
  });
}

function isChildInteractionEvent(event: SessionEvent): boolean {
  return (
    event.type === SessionEventType.PermissionRequested ||
    event.type === SessionEventType.PermissionResolved ||
    event.type === SessionEventType.PermissionDenied
  );
}

/**
 * The external runtime closing (III): Close the runtime's **mutually isolated** ports.
 *
 * The child runtime recognizes only its own sessionId, which is not an identity the client can respond to. dwf actor and legacy
 * workflow children previously took `providerRuntimeHeadersPort` / `permissionBroker` directly from `appOptions`,
 * so they request with `sess_dwf-…`; `requireSession` on the package route fails, the response is never sent,
 * and the subagent hangs permanently before the first model request (8 child agents, 80 minutes with no events). At that time, core's internal subagent relied on
 * two private wrapper conversions, with mismatched pairs in three places—rules scattered across call sites are bound to fail.
 *
 * Requirements: the origin has converged to `deriveChildClientPorts`, and it may only be called by the **parent runtime**—`parentSessionId`
 * is filled in by the parent itself, so the caller cannot supply a wrong value. External runtime installations (dwf actor, legacy
 * workflow child) must obtain ports through here.
 */
export function createChildClientPorts(
  this: AgentRuntimeInternal,
  context: ChildClientPortsContext,
): ClientFacingPorts {
  return deriveChildClientPorts(
    {
      ...(this.permissionBroker === undefined ? {} : { permissionBroker: this.permissionBroker }),
      ...(this.providerRuntimeHeadersPort === undefined
        ? {}
        : { providerRuntimeHeadersPort: this.providerRuntimeHeadersPort }),
    },
    { ...context, parentSessionId: this.sessionId },
  );
}

export function getContextBuilder(this: AgentRuntimeInternal): ContextBuilder {
  if (!this.contextBuilder) {
    this.contextBuilder = this.createContextBuilderFromSnapshot(
      this.createConfigOnlyContextSnapshot(this.workingDirectory),
      undefined,
      { persistEnvInfo: false },
    );
  }
  // This getter is only a synchronous preview builder; it cannot initiate messageHistory.
  // Otherwise the first executeTurn round will skip context source analysis, causing the real workspace context to be lost.
  return this.contextBuilder;
}

export function getPendingPermissionRequests(
  this: AgentRuntimeInternal,
): PermissionBrokerRequest[] {
  if (!isInspectablePermissionBroker(this.permissionBroker)) return [];
  return this.permissionBroker.listPendingRequests();
}

export async function getProjection(this: AgentRuntimeInternal): Promise<SessionProjection> {
  return this.rebuildProjection();
}

export function getSessionId(this: AgentRuntimeInternal): SessionId {
  return this.sessionId;
}

function filterRuntimeVisibleTools(
  this: AgentRuntimeInternal,
  tools: ModelToolContract[],
): ModelToolContract[] {
  const visibleTools = filterPhoneLocalVisibleTools(this, filterEmbeddedSearchRuntimeVisibleTools(this, tools));
  // The provider-visible tool order belongs to the final output boundary; the toolset only decides which tool collection is visible.
  return orderProviderVisibleToolContracts(visibleTools);
}

function shouldExposeWebSearch(this: AgentRuntimeInternal, model?: Model): boolean {
  // Non-model calls only enumerate the complete registry for persistence and UI Metadata use; real execution always enters
  // the current Active Model, and read-only access takes the complete facts of its frozen capability.
  if (!model) return true;
  // No provider or backend web search for a phone-local conversation (row 1706).
  if (this.config.phoneControl?.localOnly) return false;
  return isWebSearchOffered(model, this.config.webSearch);
}

/**
 * WebSearch is offered when the provider's built-in search may be used, or when the user chose a
 * search backend in Settings (specs/web-search.md).
 */
function shouldExposeImageSearch(this: AgentRuntimeInternal, model?: Model): boolean {
  if (!model) return true;
  if (this.config.phoneControl?.localOnly) return false;
  return isImageSearchOffered(this.config.webSearch);
}

/** ImageSearch is offered only when the chosen backend has an image endpoint (specs/image-search.md). */
export function isImageSearchOffered(preference: AgentRuntimeConfig["webSearch"]): boolean {
  return preference?.backend === "searxng" || preference?.backend === "brave";
}

export function isWebSearchOffered(
  model: Model,
  preference: AgentRuntimeConfig["webSearch"],
): boolean {
  if (model.properties.supportsNativeWebSearch && preference?.useProviderSearch !== false) {
    return true;
  }
  return preference?.backend !== undefined;
}
import { resolveExecutionState } from "@orvlet/shared";
