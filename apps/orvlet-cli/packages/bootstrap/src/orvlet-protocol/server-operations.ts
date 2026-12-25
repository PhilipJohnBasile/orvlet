import { ensureScheduledTaskRecord, withScheduledTaskOwner } from "./scheduled-task-owner.js";
import { acceptTaskCreation, assertTaskCreationProfiles, matchesTaskCreation } from "./task-creation-receipt.js";
/* eslint-disable max-lines -- Orvlet Protocol of session/workspace The same method is shared server context and snapshot helpers, The migration period is first concentrated. */
import { closeProtocolSession, resetProtocolCloseFault } from "./session-close.js";
import { observeSessionDebug } from "./session-debug.js";
import {
  isRememberedTemporarySession,
  listRememberedTemporarySessionIds,
  rememberTemporarySession,
  resolveTemporarySessionStorageRoot,
} from "./temporary-sessions.js";
import {
  establishSessionAgentProfile,
  inheritSessionAgentProfile,
  resolveAgentProfileStorageRoot,
  resolveDotSettingsPath,
} from "./session-agent-profile.js";
import {
  applyRecipeServers,
  applyRecipeToolLimit,
  establishSessionRecipeLimits,
  inheritSessionRecipeLimits,
} from "./session-recipe-limits.js";
import {
  establishSessionPermissionProfile,
  inheritSessionPermissionProfile,
  sessionPermissionProfileRuntimeConfig,
} from "./session-permission-profile.js";
import {
  TASK_LIST_SESSION_TYPES,
  isTaskListSessionType,
} from "../orvlet-protocol-v4/task-list-session-membership.js";
import { resolveEffectiveBashShellSelection } from "@orvlet/adapters/exec";
import { inputIntentMetadata } from "../orvlet-protocol-v4/commands/input-intent.js";
import { createModelExecutionContext } from "./model-execution.js";
import type { SendInputOptions } from "../app/types.js";
import { isPrivateComposerMessage, repairPersistedRemoteSessionPaths, type TurnAttachment } from "@orvlet/core";
import {
  CoreErrorType,
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  createMessageId,
  createPartId,
  createSessionId,
  selectActiveConversationBranch,
  createCoreError,
  parseRewindTriggeredPayload,
  RewindScope,
  RewindStrategy,
  type EventId,
  type ExecutionShellSelection,
  type MessageWithParts,
  type ModelSelection,
  type MessageId,
  type ModelId,
  type ModelProviderId,
  type QueryId,
  type SessionEvent,
  SessionEventType,
  type SessionId,
  type SessionInfo,
  type SessionTaskType,
  type CollaborationMode,
  type TargetCompletionVerificationPayload,
  type TraceId,
  type TurnBackgroundAttribution,
  type TurnId,
  type UsageStorePort,
  type WorkspaceId,
} from "@orvlet/contracts";
import { readTaskAiUsage } from "./task-ai-usage.js";
import {
  learnedShortcutEventRecorder,
  withLearnedShortcutRecording,
} from "./learned-shortcut-recorder.js";
import {
  DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
  ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  orvletProtocolErrorCodes,
  orvletProtocolMethods,
  orvletProtocolNotifications,
  orvletRecordLearnedShortcutResultSchema,
  orvletSessionCancelBackgroundTaskParamsSchema,
  orvletSessionCompactParamsSchema,
  orvletSessionCloseParamsSchema,
  orvletSessionCreateParamsSchema,
  orvletSessionEventsParamsSchema,
  orvletSessionForkParamsSchema,
  orvletSessionGoalParamsSchema,
  orvletSessionListParamsSchema,
  orvletSessionMessagesParamsSchema,
  orvletSessionReadParamsSchema,
  orvletSessionRuntimePreferencesResultSchema,
  orvletSessionResumeParamsSchema,
  orvletSessionSendParamsSchema,
  orvletSessionSetModeParamsSchema,
  orvletSessionSetOutputStyleParamsSchema,
  orvletSessionSetPhoneControlParamsSchema,
  orvletSessionSetModelParamsSchema,
  orvletSessionSetThoughtLevelParamsSchema,
  orvletSessionStopParamsSchema,
  orvletSessionSubscribeParamsSchema,
  orvletSessionSubagentsParamsSchema,
  orvletTaskTokenUsageParamsSchema,
  orvletUsageStatsParamsSchema,
  orvletWorkspaceGenerateTextParamsSchema,
  getConversationMessageProjectionPolicy,
  parseRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type OrvletSessionCreateParams,
  type OrvletDeliveryKind,
  type OrvletSessionRuntimePreferencesScope,
  type OrvletSessionRuntimePreferencesResult,
  type OrvletModelContextBudgetStrategy,
  type OrvletProtocolTrace,
  type OrvletSessionEvent,
  type OrvletSessionHistoryTarget,
  type OrvletSessionResumeParams,
  type OrvletStateUpdatedNotification,
  type OrvletWorkspaceRef,
  APPLE_DATA_MCP_SERVER_NAME,
  buildAppleDataMcpServerConfig,
  type AppleDataRuntimePreference,
  type WebSearchRuntimePreference,
} from "@orvlet/shared";
import type { InheritedContextBundle } from "@orvlet/shared/config-inheritance";
import {
  buildPersistedSessionWorkspaceRef,
  buildSessionSnapshot,
  buildWorkspaceRef,
  formatProtocolModelSelection,
  mapMessageWithParts,
  mapSessionEventForProtocol,
  mapSessionInfo,
  resolveSessionContextUsage,
  shouldExposeSessionEventToProtocol,
} from "./mapper.js";
import { optionalModelSelectionFromString } from "./model-mapper.js";
import {
  ProtocolRequestError,
  assertExpectedRevision,
  createProtocolRootTraceContext,
  parseParams,
  requireSession,
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolSessionRecord,
  type OrvletProtocolToolInputTransmissionState,
} from "./server-types.js";
import { createWorkspaceOrvletApp, ensureSessionModelAvailable } from "./workspace-model-runtime.js";
import { buildAppUsageSnapshot, resolveTzOffsetMs } from "./usage-stats-builder.js";
import { createProtocolInteractionBroker } from "./interaction-broker.js";
import { createProtocolAutomationPort } from "./automation-port.js";
import { createProtocolComputerUseBroker } from "./computer-use-broker.js";
import { createProtocolPhoneControlBroker } from "./phone-control-broker.js";
import { createProtocolBrowserControlBroker } from "./browser-control-broker.js";
import { protocolMcpServersToRuntimeMcpConfig } from "./protocol-mcp-config.js";
import { projectIdFromDirectory } from "../app/paths.js";
import {
  collectSubagentChildSessionIds,
  paginateEndedSubagents,
  projectSessionSubagents,
} from "./subagent-session-query.js";
import { runSessionModelConfigMutation } from "../orvlet-protocol-v4/model-config-mutation.js";
import { getSessionLifecycle, markSessionRuntimeReady, runWithSessionResidencyFinalization } from "./session-residency.js";
import { refreshFolderTrustHookPolicy } from "../app/folder-trust-hook-policy.js";
import { observeTurnInterruptionEvent } from "./turn-interruption-host.js";

const PLAN_MODE_GOAL_CONTINUATION_SKIPPED_MESSAGE = "Plan mode It is recorded goal, It will not continue automatically.";
const SLOW_SNAPSHOT_LOG_THRESHOLD_MS = 1000;

type ProtocolGoalTarget = NonNullable<
  Awaited<ReturnType<NonNullable<OrvletProtocolSessionRecord["app"]["readTarget"]>>>
>;

type OrvletSessionRecordParams = (
  | OrvletSessionCreateParams
  | (OrvletSessionResumeParams & {
      mode?: OrvletSessionCreateParams["mode"];
      model?: OrvletSessionCreateParams["model"];
      parentSessionId?: OrvletSessionCreateParams["parentSessionId"];
      thoughtLevel?: OrvletSessionCreateParams["thoughtLevel"];
      // The automated session will generate the second time the title is closed during the creation period, and create/resume
      // shared record the initial function; resume The compatibility branch must also declare the strategy field.
      titleGenerationEnabled?: OrvletSessionCreateParams["titleGenerationEnabled"];
    })
) & { taskType?: SessionTaskType };

interface SessionStartupPreferences {
  memoryEnabled: boolean;
  /** Recall relevant memories into each user turn (specs/memory-auto-recall.md); absent means off. */
  memoryAutoRecallEnabled?: boolean;
  /** Prompt history (specs/history-persistence.md); absent means `save-all`. */
  historyPersistence?: "save-all" | "none";
  /** Secure wipe on delete (specs/recoverable-deletes.md). */
  secureWipeOnDelete?: boolean;
  /** Computer Use (specs/computer-use.md); absent or disabled means no Computer Use tools. */
  computerUse?: { enabled: boolean; allowedApps: string[]; readOnlyApps: string[]; deniedApps: string[] };
  /** Web search backend choice (specs/web-search.md); absent means provider search only. */
  webSearch?: WebSearchRuntimePreference;
  /** GenerateImage (specs/orvlet-engine-images.md); absent means not offered. */
  imageGeneration?: import("@orvlet/shared").ImageGenerationRuntimePreference;
  /** GenerateMedia (specs/media-creation-jobs.md); absent means not offered. */
  mediaGeneration?: import("@orvlet/shared").MediaGenerationRuntimePreference;
  /** Account connectors of the project (specs/account-connectors.md); absent means none. */
  accountConnectors?: import("@orvlet/shared/account-connectors").AccountConnectorsRuntimePreference;
  /** Prompt-injection warnings (specs/prompt-injection-warnings.md); absent means "warn". */
  promptInjection?: import("@orvlet/shared/prompt-injection").PromptInjectionRuntimePreference;
  /** Phone-local conversation (row 1706); absent means not locked. */
  phoneControl?: import("@orvlet/shared/phone-control").PhoneControlRuntimePreference;
  /** Git rules for agent commands (specs/git-agent-policy.md); absent means no restriction. */
  gitAgentPolicy?: import("@orvlet/shared/git-agent-policy").GitAgentPolicy;
  /** Apple data connectors (specs/apple-connectors.md); absent means no `apple_data` server. */
  appleData?: AppleDataRuntimePreference;
  modelContextBudgetStrategy: OrvletModelContextBudgetStrategy;
  autoCompactThresholdPercent?: number;
  autoCompactStrategy?: import("@orvlet/shared").AutoCompactStrategy;
  systemPromptProfile?: import("@orvlet/shared/system-prompt-profiles").SystemPromptProfileId;
  attachmentTokenBudget?: number;
  contextHandoffMaxChars?: number;
  nativeSearchEnhancementsEnabled: boolean;
  /** Host-composed workspace instructions (specs/project-environments.md); absent means none. */
  workspaceInstructions?: string;
  tasteInstructionSnapshot?: import("@orvlet/shared").TasteInstructionSnapshot;
  /** Output style of the task or the global default (specs/personalization.md); absent is Default. */
  outputStyle?: { id: string; name: string; prompt: string; reminder?: string };
  /** Config inherited from other agent tools (specs/config-inheritance.md); absent means none. */
  inheritedContext?: InheritedContextBundle;
  /**
   * Approved inherited MCP servers answered by the Host (specs/config-inheritance.md). Used when the
   * create/resume params carry none, e.g. a v4 conversation whose runtime was released and rebuilt.
   */
  inheritedMcpServers?: OrvletSessionRuntimePreferencesResult["inheritedMcpServers"];
  resolveInitialBashShellSelection: () => Promise<ExecutionShellSelection | undefined>;
}

type SessionStartupPreferencesSource =
  | { kind: "host" }
  | { kind: "inherit"; parent: OrvletProtocolSessionRecord };

function resolveSupportedAppThoughtLevel(
  app: Pick<OrvletProtocolSessionRecord["app"], "listThoughtLevels">,
  thoughtLevel: string | undefined,
): string | undefined {
  const normalizedThoughtLevel = thoughtLevel?.trim();
  if (!normalizedThoughtLevel) {
    return undefined;
  }
  const supportedLevels = app.listThoughtLevels();
  return supportedLevels.includes(normalizedThoughtLevel) ? normalizedThoughtLevel : undefined;
}

const DEFAULT_PROTOCOL_EVENT_SEQUENCE_KEY = "__default__";
const PROTOCOL_TOOL_INPUT_DELTA_BATCH_MAX_CHARS = 4 * 1024;
const PROTOCOL_TOOL_INPUT_DELTA_BATCH_MAX_INTERVAL_MS = 750;
const PROTOCOL_TEXT_STREAMING_DELTA_BATCH_MAX_CHARS = 2 * 1024;
const PROTOCOL_TEXT_STREAMING_DELTA_BATCH_MAX_INTERVAL_MS = 250;

type ProtocolStreamingDeltaKind = "reasoning_delta" | "text_delta" | "tool_input_delta";

interface ProtocolStreamingDeltaBatchInfo {
  batchKey: string;
  delta: string;
  kind: ProtocolStreamingDeltaKind;
  maxChars: number;
  shouldFlushFirstDelta: boolean;
  timestampMs: number;
}

interface ProtocolStreamingDeltaBatch {
  batchKey: string;
  delta: string;
  event: SessionEvent;
  kind: ProtocolStreamingDeltaKind;
  maxChars: number;
  startedAtMs: number;
  updatedAtMs: number;
}

interface LiveProtocolStreamingDeltaBatch {
  batch?: ProtocolStreamingDeltaBatch;
  flushedFirstDeltaBatchKeys: Set<string>;
  lastFlushAtByBatchKey: Map<string, number>;
}

const liveProtocolStreamingDeltaBatches = new WeakMap<
  OrvletProtocolSessionRecord,
  Map<string, LiveProtocolStreamingDeltaBatch>
>();

function protocolEventSequenceKey(deliveryKind?: OrvletDeliveryKind): string {
  return deliveryKind ?? DEFAULT_PROTOCOL_EVENT_SEQUENCE_KEY;
}

function getProtocolEventSequenceState(
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
) {
  const key = protocolEventSequenceKey(deliveryKind);
  const existing = record.protocolEventSequences.get(key);
  if (existing) {
    return existing;
  }
  const created = {
    lastSeq: 0,
    seqBySourceEventKey: new Map<string, number>(),
  };
  record.protocolEventSequences.set(key, created);
  return created;
}

function getProtocolToolInputTransmissionState(
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
): OrvletProtocolToolInputTransmissionState {
  const key = protocolEventSequenceKey(deliveryKind);
  const existing = record.protocolToolInputTransmissions.get(key);
  if (existing) {
    return existing;
  }
  const created: OrvletProtocolToolInputTransmissionState = {
    streamedToolCallIdsWithInput: new Set(),
  };
  record.protocolToolInputTransmissions.set(key, created);
  return created;
}

function protocolSourceEventKey(event: SessionEvent): string {
  return event.sequenceNumber > 0 ? `seq:${event.sequenceNumber}` : `event:${String(event.id)}`;
}

function assignProtocolEventSeq(
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
  deliveryKind?: OrvletDeliveryKind,
): number {
  const state = getProtocolEventSequenceState(record, deliveryKind);
  const sourceEventKey = protocolSourceEventKey(event);
  const existing = state.seqBySourceEventKey.get(sourceEventKey);
  if (existing !== undefined) {
    return existing;
  }
  const nextSeq = state.lastSeq + 1;
  state.lastSeq = nextSeq;
  state.seqBySourceEventKey.set(sourceEventKey, nextSeq);
  return nextSeq;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function getLiveProtocolStreamingDeltaBatchState(
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
): LiveProtocolStreamingDeltaBatch {
  let byDeliveryKind = liveProtocolStreamingDeltaBatches.get(record);
  if (!byDeliveryKind) {
    byDeliveryKind = new Map();
    liveProtocolStreamingDeltaBatches.set(record, byDeliveryKind);
  }
  const key = protocolEventSequenceKey(deliveryKind);
  const existing = byDeliveryKind.get(key);
  if (existing) {
    return existing;
  }
  const created: LiveProtocolStreamingDeltaBatch = {
    flushedFirstDeltaBatchKeys: new Set(),
    lastFlushAtByBatchKey: new Map(),
  };
  byDeliveryKind.set(key, created);
  return created;
}

function buildProtocolStreamingDeltaBatchKey(params: {
  assistantMessageId?: string;
  inputId?: string;
  kind: ProtocolStreamingDeltaKind;
  partId?: string;
  parentToolUseId?: string;
  toolCallId?: string;
}): string {
  return [
    params.kind,
    params.assistantMessageId ?? "",
    params.inputId ?? "",
    params.partId ?? "",
    params.parentToolUseId ?? "",
    params.toolCallId ?? "",
  ].join(":");
}

function readProtocolStreamingParentToolUseId(
  payload: Record<string, unknown>,
): string | undefined {
  const direct = stringValue(payload.parentToolUseId) ?? stringValue(payload.parentToolCallId);
  if (direct) {
    return direct;
  }
  const meta = asRecord(payload._meta);
  const orvlet = asRecord(meta.orvlet);
  return (
    stringValue(meta.parentToolUseId) ??
    stringValue(meta.parentToolCallId) ??
    stringValue(orvlet.parentToolUseId) ??
    stringValue(orvlet.parentToolCallId)
  );
}

function timestampMsForProtocolEvent(event: SessionEvent): number {
  const timestampMs = event.timestamp.getTime();
  return Number.isFinite(timestampMs) ? timestampMs : 0;
}

function readStreamingDeltaBatchableEvent(
  event: SessionEvent,
): ProtocolStreamingDeltaBatchInfo | null {
  if (event.type !== SessionEventType.ModelStreaming) {
    return null;
  }
  const payload = asRecord(event.payload);
  const kind = stringValue(payload.kind) as ProtocolStreamingDeltaKind | undefined;
  if (kind !== "tool_input_delta" && kind !== "text_delta" && kind !== "reasoning_delta") {
    return null;
  }
  const delta = stringValue(payload.delta);
  if (!delta) {
    return null;
  }
  const assistantMessageId = stringValue(payload.assistantMessageId);
  const inputId = stringValue(payload.inputId);
  const partId = stringValue(payload.partId);
  const parentToolUseId = readProtocolStreamingParentToolUseId(payload);
  const toolCallId = stringValue(payload.toolCallId);
  if (kind === "tool_input_delta" && !toolCallId) {
    return null;
  }
  return {
    batchKey: buildProtocolStreamingDeltaBatchKey({
      assistantMessageId,
      inputId,
      kind,
      partId,
      parentToolUseId,
      toolCallId,
    }),
    delta,
    kind,
    maxChars:
      kind === "tool_input_delta"
        ? PROTOCOL_TOOL_INPUT_DELTA_BATCH_MAX_CHARS
        : PROTOCOL_TEXT_STREAMING_DELTA_BATCH_MAX_CHARS,
    shouldFlushFirstDelta:
      kind === "text_delta" || kind === "reasoning_delta" || kind === "tool_input_delta",
    timestampMs: timestampMsForProtocolEvent(event),
  };
}

function mergeProtocolStreamingDeltaBatch(
  batch: ProtocolStreamingDeltaBatch | undefined,
  event: SessionEvent,
  deltaInfo: ProtocolStreamingDeltaBatchInfo,
): ProtocolStreamingDeltaBatch {
  if (!batch || batch.batchKey !== deltaInfo.batchKey) {
    return {
      batchKey: deltaInfo.batchKey,
      delta: deltaInfo.delta,
      event,
      kind: deltaInfo.kind,
      maxChars: deltaInfo.maxChars,
      startedAtMs: deltaInfo.timestampMs,
      updatedAtMs: deltaInfo.timestampMs,
    };
  }
  return {
    batchKey: deltaInfo.batchKey,
    delta: `${batch.delta}${deltaInfo.delta}`,
    event,
    kind: deltaInfo.kind,
    maxChars: deltaInfo.maxChars,
    startedAtMs: batch.startedAtMs,
    updatedAtMs: deltaInfo.timestampMs,
  };
}

function materializeProtocolStreamingDeltaBatch(batch: ProtocolStreamingDeltaBatch): SessionEvent {
  const payload = asRecord(batch.event.payload);
  return {
    ...batch.event,
    payload: {
      ...payload,
      delta: batch.delta,
    },
  };
}

function rememberProtocolStreamingDeltaBatchFlush(
  lastFlushAtByBatchKey: Map<string, number>,
  batch: ProtocolStreamingDeltaBatch,
): void {
  lastFlushAtByBatchKey.set(batch.batchKey, batch.updatedAtMs);
}

function shouldFlushProtocolStreamingDeltaBatchForInterval(
  batch: ProtocolStreamingDeltaBatch,
  lastFlushAtByBatchKey: Map<string, number>,
): boolean {
  const lastFlushAt = lastFlushAtByBatchKey.get(batch.batchKey);
  if (lastFlushAt === undefined) {
    return false;
  }
  // active Flow of task function call Not just to press 4KB The budget is packed.
  // The Single JSON The parameters will protocol The boundary remains for a long time and appears as the tool card parameters are no longer streaming updates.
  const maxIntervalMs =
    batch.kind === "tool_input_delta"
      ? PROTOCOL_TOOL_INPUT_DELTA_BATCH_MAX_INTERVAL_MS
      : PROTOCOL_TEXT_STREAMING_DELTA_BATCH_MAX_INTERVAL_MS;
  return batch.updatedAtMs - lastFlushAt >= maxIntervalMs;
}

function markStreamedToolInputIfPresent(
  mappedEvent: OrvletSessionEvent,
  toolInputTransmissions: OrvletProtocolToolInputTransmissionState,
): void {
  if (mappedEvent.type !== "model.streaming") {
    return;
  }
  const payload = asRecord(mappedEvent.payload);
  if (payload.kind !== "tool_call" || !("input" in payload)) {
    return;
  }
  const toolCallId = stringValue(payload.toolCallId);
  if (!toolCallId) {
    return;
  }
  toolInputTransmissions.streamedToolCallIdsWithInput.add(toolCallId);
}

function omitDuplicateScheduledToolInput(
  event: SessionEvent,
  mappedEvent: OrvletSessionEvent,
  toolInputTransmissions: OrvletProtocolToolInputTransmissionState,
): OrvletSessionEvent {
  markStreamedToolInputIfPresent(mappedEvent, toolInputTransmissions);
  if (event.type !== SessionEventType.ToolCallScheduled || mappedEvent.type !== "tool.updated") {
    return mappedEvent;
  }
  const payload = asRecord(mappedEvent.payload);
  if (payload.kind !== "scheduled" || !("input" in payload)) {
    return mappedEvent;
  }
  const toolCallId = stringValue(payload.toolCallId);
  if (!toolCallId || !toolInputTransmissions.streamedToolCallIdsWithInput.has(toolCallId)) {
    return mappedEvent;
  }

  const nextPayload: Record<string, unknown> = { ...payload };
  const input = nextPayload.input;
  delete nextPayload.input;
  nextPayload.inputByteLength = measureJsonBytes(input);
  nextPayload.inputOmitted = true;
  nextPayload.inputRef = "model_stream";
  // The performance repair: AI SDK of tool_call already in model.streaming Delivery is complete input;
  // scheduled Only life cycle boundaries, repeated carrying Write/Edit The big numbers will give stdio and renderer double to increase.
  return {
    ...mappedEvent,
    payload: nextPayload,
  };
}

function mapProtocolPromptAttachments(
  attachments: unknown[] | undefined,
): TurnAttachment[] | undefined {
  const mapped = (attachments ?? [])
    .map(mapProtocolPromptAttachment)
    .filter((attachment): attachment is TurnAttachment => attachment !== undefined);
  return mapped.length > 0 ? mapped : undefined;
}

function mapProtocolPromptAttachment(attachment: unknown): TurnAttachment | undefined {
  const record = asRecord(attachment);
  const kind = stringValue(record.kind);
  const filename = stringValue(record.filename) ?? "attachment";
  const localPath = stringValue(record.localPath);
  const mimeType = stringValue(record.mimeType);
  const isPdf =
    kind === "pdf" || mimeType?.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
  // GUI Use of the agreement attachment kind/localPath/dataBase64, while core runtime Only recognize type/path/content.
  // This is the terminology of the agreement to be translated, and to avoid the renderer The transmission form is disappeared agent within .
  // Showing information ( filename/mimeType/sizeBytes)in the agreement of the border security,
  // TurnStarted The incident and v4 userInput row The attachment show is no longer dependent basename/Extension of the assumption.
  const displayMeta = {
    filename,
    ...(mimeType ? { mimeType } : {}),
    ...(typeof record.sizeBytes === "number" ? { sizeBytes: record.sizeBytes } : {}),
  };
  if (isPdf) {
    if (localPath) {
      return { path: localPath, type: "pdf", ...displayMeta };
    }
    const dataBase64 = stringValue(record.dataBase64);
    return dataBase64
      ? {
          content: `data:application/pdf;base64,${dataBase64}`,
          path: filename,
          type: "pdf",
          ...displayMeta,
        }
      : undefined;
  }
  if (kind === "image") {
    if (localPath) {
      return { path: localPath, type: "image", ...displayMeta };
    }
    const dataBase64 = stringValue(record.dataBase64);
    const mimeType = stringValue(record.mimeType) ?? "image/*";
    return dataBase64
      ? {
          content: `data:${mimeType};base64,${dataBase64}`,
          path: filename,
          type: "image",
          ...displayMeta,
        }
      : undefined;
  }

  // video: localPath 0 copy ( agent Read the documents for a large-scale exam); Web Ended dataBase64 The group data URL inline.
  if (kind === "video") {
    if (localPath) {
      return { path: localPath, type: "video", ...displayMeta };
    }
    const dataBase64 = stringValue(record.dataBase64);
    const mimeType = stringValue(record.mimeType) ?? "video/mp4";
    return dataBase64
      ? {
          content: `data:${mimeType};base64,${dataBase64}`,
          path: filename,
          type: "video",
          ...displayMeta,
        }
      : undefined;
  }

  // Audio (specs/orvlet-engine-audio-input.md): the desktop composer sends a WAV/MP3 file as a file
  // with an audio MIME type; both become an audio turn attachment, resolved and gated by the runtime.
  if (kind === "audio" || (kind === "file" && mimeType?.toLowerCase().startsWith("audio/"))) {
    if (localPath) return { path: localPath, type: "audio", ...displayMeta };
    const dataBase64 = stringValue(record.dataBase64);
    return dataBase64
      ? { content: `data:${mimeType ?? "audio/wav"};base64,${dataBase64}`, path: filename, type: "audio", ...displayMeta }
      : undefined;
  }

  if (kind === "file") {
    if (localPath) {
      return {
        path: localPath,
        ...(kind === "file" && stringValue(record.sourceKind) === "clipboard-text"
          ? { sourceKind: "clipboard-text" as const }
          : {}),
        type: "file",
        ...displayMeta,
      };
    }
    const textContent = stringValue(record.textContent);
    if (textContent !== undefined) {
      return {
        content: textContent,
        path: filename,
        type: "file",
        ...displayMeta,
      };
    }
    const decoded = decodeTextProtocolAttachment(record);
    return decoded !== undefined
      ? { content: decoded, path: filename, type: "file", ...displayMeta }
      : undefined;
  }

  return undefined;
}

function decodeTextProtocolAttachment(record: Record<string, unknown>): string | undefined {
  const dataBase64 = stringValue(record.dataBase64);
  if (!dataBase64) return undefined;
  const sizeBytes = numberValue(record.sizeBytes);
  if (sizeBytes !== undefined && sizeBytes > 64 * 1024) return undefined;
  try {
    return Buffer.from(dataBase64, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

function shouldHideProtocolSessionEvent(
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
): boolean {
  const payload = asRecord(event.payload);
  const querySource = stringValue(payload.querySource);
  if (event.type === "model_request" && querySource === "session_title") {
    return true;
  }
  if (event.type === "model_network_status" && querySource === "session_title") {
    // It cannot be created by the title suppress Signs are hidden model_network_status:
    // The title request will be re-examined by the subsequent request retry The incident also caused app The lower right corner of the input box does not see the number of re-examinations.
    // status The incident belt querySource, Only hidden titles create their own network status.
    return true;
  }
  if (event.type === "model_complete" && querySource === "session_title") {
    return true;
  }
  return false;
}

function mapProtocolSessionEvent(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
  deliveryKind?: OrvletDeliveryKind,
  options: {
    toolInputTransmissions?: OrvletProtocolToolInputTransmissionState;
  } = {},
): OrvletSessionEvent | null {
  if (shouldHideProtocolSessionEvent(record, event)) {
    return null;
  }
  if (!shouldExposeSessionEventToProtocol(event)) {
    const payload = asRecord(event.payload);
    context.logger?.debug("Orvlet Protocol session event filtered", {
      event: "orvlet_protocol.session_event.filtered",
      eventId: String(event.id),
      module: "bootstrap.orvlet_protocol",
      payloadKind: stringValue(payload.kind),
      sessionEventSequenceNumber: event.sequenceNumber,
      sessionEventType: event.type,
      sessionId: String(event.sessionId),
      turnId: event.turnId ? String(event.turnId) : undefined,
    });
    return null;
  }
  // eventStore of sequenceNumber It is an internal full volume of records, containing a filtered protocol
  // tool_input_delta The high frequency model is medium. Orvlet Protocol of seq is UI/replay The recovery key,
  // Sequence numbers must be strictly consecutive in the client-visible protocol event stream, not exposing internal storage sequence numbers directly.
  // sequenceNumber=0 of subagent mirror/live-only The incident did not enter the father eventStore, must also
  // by eventId Distribution of Independence seq, Not all can be used the same 0 The shooting number.
  const protocolSeq = assignProtocolEventSeq(record, event, deliveryKind);
  const mappedEvent = mapSessionEventForProtocol(event, deliveryKind, {
    seq: protocolSeq,
  });
  if (!mappedEvent) {
    return null;
  }
  return omitDuplicateScheduledToolInput(
    event,
    mappedEvent,
    options.toolInputTransmissions ?? getProtocolToolInputTransmissionState(record, deliveryKind),
  );
}

async function readProtocolSessionEvents(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
  options: { afterSeq?: number; limit?: number } = {},
): Promise<OrvletSessionEvent[]> {
  const events = await record.eventStore.getEvents(record.app.sessionId as SessionId);
  const visibleEvents: OrvletSessionEvent[] = [];
  const toolInputTransmissions: OrvletProtocolToolInputTransmissionState = {
    streamedToolCallIdsWithInput: new Set(),
  };
  let pendingStreamingDeltaBatch: ProtocolStreamingDeltaBatch | undefined;
  const flushedFirstDeltaBatchKeys = new Set<string>();
  const lastFlushAtByBatchKey = new Map<string, number>();
  const pushMappedEvent = (event: SessionEvent): void => {
    const mappedEvent = mapProtocolSessionEvent(context, record, event, deliveryKind, {
      toolInputTransmissions,
    });
    if (!mappedEvent) return;
    if (options.afterSeq !== undefined && mappedEvent.seq <= options.afterSeq) return;
    visibleEvents.push(mappedEvent);
  };
  const flushPendingStreamingDeltaBatch = (): void => {
    if (!pendingStreamingDeltaBatch) {
      return;
    }
    rememberProtocolStreamingDeltaBatchFlush(lastFlushAtByBatchKey, pendingStreamingDeltaBatch);
    pushMappedEvent(materializeProtocolStreamingDeltaBatch(pendingStreamingDeltaBatch));
    pendingStreamingDeltaBatch = undefined;
  };
  const resetPendingStreamingDeltaBatch = (): void => {
    flushPendingStreamingDeltaBatch();
    flushedFirstDeltaBatchKeys.clear();
    lastFlushAtByBatchKey.clear();
  };
  for (const event of events) {
    if (
      shouldHideProtocolSessionEvent(record, event) ||
      !shouldExposeSessionEventToProtocol(event)
    ) {
      resetPendingStreamingDeltaBatch();
      pushMappedEvent(event);
      continue;
    }
    const deltaInfo = readStreamingDeltaBatchableEvent(event);
    if (deltaInfo) {
      if (
        pendingStreamingDeltaBatch &&
        pendingStreamingDeltaBatch.batchKey !== deltaInfo.batchKey
      ) {
        flushPendingStreamingDeltaBatch();
      }
      pendingStreamingDeltaBatch = mergeProtocolStreamingDeltaBatch(
        pendingStreamingDeltaBatch,
        event,
        deltaInfo,
      );
      if (deltaInfo.shouldFlushFirstDelta && !flushedFirstDeltaBatchKeys.has(deltaInfo.batchKey)) {
        flushPendingStreamingDeltaBatch();
        flushedFirstDeltaBatchKeys.add(deltaInfo.batchKey);
        continue;
      }
      if (
        pendingStreamingDeltaBatch.delta.length >= pendingStreamingDeltaBatch.maxChars ||
        shouldFlushProtocolStreamingDeltaBatchForInterval(
          pendingStreamingDeltaBatch,
          lastFlushAtByBatchKey,
        )
      ) {
        flushPendingStreamingDeltaBatch();
      }
      continue;
    }
    resetPendingStreamingDeltaBatch();
    pushMappedEvent(event);
  }
  flushPendingStreamingDeltaBatch();
  return options.limit ? visibleEvents.slice(-options.limit) : visibleEvents;
}

async function getProtocolEventSeq(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
): Promise<number> {
  await readProtocolSessionEvents(context, record, deliveryKind);
  return getProtocolEventSequenceState(record, deliveryKind).lastSeq;
}

function logProtocolSessionEventSent(
  context: OrvletProtocolAgentServerContext,
  sourceEvent: SessionEvent,
  mappedEvent: OrvletSessionEvent,
): void {
  const payload =
    typeof mappedEvent.payload === "object" && mappedEvent.payload !== null
      ? (mappedEvent.payload as Record<string, unknown>)
      : {};
  const protocolMessage = {
    method: "session/event",
    params: mappedEvent,
  };
  context.logger?.debug("Orvlet Protocol session event sent", {
    deliveryKind: mappedEvent.deliveryKind,
    event: "orvlet_protocol.session_event.sent",
    eventId: mappedEvent.eventId,
    method: "session/event",
    module: "bootstrap.orvlet_protocol",
    payloadKeys: Object.keys(payload).sort(),
    payloadKind: typeof payload.kind === "string" ? payload.kind : undefined,
    payloadSummary: summarizeProtocolPayload(payload),
    protocolMessageBytes: measureJsonBytes(protocolMessage),
    protocolPayloadBytes: measureJsonBytes(mappedEvent.payload),
    protocolEventType: mappedEvent.type,
    protocolSeq: mappedEvent.seq,
    sessionEventSequenceNumber: sourceEvent.sequenceNumber,
    sessionEventType: sourceEvent.type,
    sessionId: mappedEvent.sessionId,
    turnId: mappedEvent.turnId,
  });
}

function summarizeProtocolPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  copyStringFields(summary, payload, [
    "action",
    "anchorId",
    "assistantMessageId",
    "inputId",
    "kind",
    "queryId",
    "reason",
    "requestId",
    "resultPartId",
    "source",
    "status",
    "taskId",
    "terminalId",
    "toolCallId",
    "toolName",
  ]);
  copyBooleanFields(summary, payload, ["concurrentSafe", "destructive", "done", "readOnly"]);
  copyNumberFields(summary, payload, [
    "durationMs",
    "elapsedMs",
    "outputBytes",
    "stderrBytes",
    "stdoutBytes",
    "tokenCount",
    "toolCallCount",
  ]);
  copyByteLength(summary, payload, "content", "contentBytes");
  copyByteLength(summary, payload, "delta", "deltaBytes");
  copyByteLength(summary, payload, "input", "inputBytes");
  copyByteLength(summary, payload, "outputTail", "outputTailBytes");
  copyByteLength(summary, payload, "previousTarget", "previousTargetBytes");
  copyByteLength(summary, payload, "response", "responseBytes");
  copyByteLength(summary, payload, "result", "resultBytes");
  copyByteLength(summary, payload, "stderrTail", "stderrTailBytes");
  copyByteLength(summary, payload, "stdoutTail", "stdoutTailBytes");
  copyByteLength(summary, payload, "target", "targetBytes");
  copyObjectKeySummary(summary, payload, "input", "input");
  copyObjectKeySummary(summary, payload, "requestHeaders", "requestHeader");
  copyObjectKeySummary(summary, payload, "responseHeaders", "responseHeader");
  copyObjectKeySummary(summary, payload, "result", "result");
  copySmallObject(summary, payload, "usage");
  copyContextUsageBreakdownSummary(summary, payload);
  return summary;
}

function copyStringFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  keys: string[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) {
      target[key] = value;
    }
  }
}

function copyBooleanFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  keys: string[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "boolean") {
      target[key] = value;
    }
  }
}

function copyNumberFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  keys: string[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      target[key] = value;
    }
  }
}

function copyByteLength(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  sourceKey: string,
  targetKey: string,
): void {
  if (source[sourceKey] !== undefined) {
    target[targetKey] = measureJsonBytes(source[sourceKey]);
  }
}

function copyObjectKeySummary(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  sourceKey: string,
  targetPrefix: string,
): void {
  const value = source[sourceKey];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return;
  }
  const keys = Object.keys(value).sort();
  target[`${targetPrefix}KeyCount`] = keys.length;
  target[`${targetPrefix}Keys`] = keys.slice(0, 20);
}

function copySmallObject(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  sourceKey: string,
): void {
  const value = source[sourceKey];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return;
  }
  if (measureJsonBytes(value) <= 1024) {
    target[sourceKey] = value;
  }
}

function copyContextUsageBreakdownSummary(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  const value = source.contextUsageBreakdown;
  if (!Array.isArray(value)) {
    return;
  }
  target.contextUsageBreakdownCount = value.length;
  target.contextUsageBreakdownSources = value
    .map((item) => asRecord(item).source)
    .filter((source): source is string => typeof source === "string")
    .slice(0, 20);
}

function measureJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    return 0;
  }
}

function slugifyImportedSession(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  return slug.length > 0 ? slug : "imported-session";
}

function isImportedHistoryMessage(
  message: MessageWithParts,
  source: NonNullable<OrvletSessionCreateParams["importedHistory"]>["source"],
): boolean {
  const messageId = String(message.info.id);
  if (/^msg_import_\d+$/u.test(messageId) || messageId.startsWith("msg_claude-import-")) {
    return true;
  }
  const messageMetadata = asRecord((message.info as unknown as { metadata?: unknown }).metadata);
  if (messageMetadata.migrationSource === source) {
    return true;
  }
  return message.parts.some((part) => {
    const partMetadata = asRecord((part as unknown as { metadata?: unknown }).metadata);
    return partMetadata.migrationSource === source;
  });
}

async function removePreviousImportedSessionHistory(params: {
  sessionStore: NonNullable<OrvletProtocolAgentServerContext["deps"]["sessionStore"]>;
  sessionId: SessionId;
  source: NonNullable<OrvletSessionCreateParams["importedHistory"]>["source"];
}): Promise<number> {
  const existingMessages = await params.sessionStore.messages({
    sessionID: params.sessionId,
  });
  let removedCount = 0;
  for (const message of existingMessages) {
    if (!isImportedHistoryMessage(message, params.source)) {
      continue;
    }
    // The old version is reused msg_import_0/msg_import_1 This kind of fixed ID.
    // The second import session will pass saveMessage of upsert Take the first one session The news is linked,
    // and retain the old time_created, It ultimately leads to session series messages, order reverses or restores empty
    // current session The migration message, retains the user’s real message that continues to talk in the import session.
    await params.sessionStore.removeMessage({
      sessionID: params.sessionId,
      messageID: message.info.id,
    });
    removedCount += 1;
  }
  return removedCount;
}

async function persistImportedSessionHistory(params: {
  context: OrvletProtocolAgentServerContext;
  record: OrvletProtocolSessionRecord;
  sessionId: SessionId;
  createParams: OrvletSessionCreateParams;
}): Promise<void> {
  const importedHistory = params.createParams.importedHistory;
  const sessionStore = params.context.deps.sessionStore;
  if (!importedHistory) return;
  if (!sessionStore) {
    throw new ProtocolRequestError(-32003, "Cannot import session history without session store");
  }

  const workspace = params.record.workspace;
  const workspaceIdentity = workspace.workspaceIdentity?.trim();
  const now = Date.now();
  // A task bundle import (specs/task-bundles.md) carries messages like the Claude Code migration.
  const messageHistory = importedHistory.source === "sharedContext" ? undefined : importedHistory;
  const createdAt =
    importedHistory.createdAt ?? messageHistory?.messages[0]?.timestamp ?? now;
  const updatedAt = messageHistory
    ? (messageHistory.updatedAt ?? messageHistory.messages.at(-1)?.timestamp ?? createdAt)
    : createdAt;
  // History imports does not execute models; the content of the message is kept when not attached, and no current selection or falsification of the source is required.
  const currentModel = optionalModelSelectionFromString(params.record.app.getModel());
  const providerId = currentModel?.providerId as ModelProviderId | undefined;
  const modelId = currentModel?.modelId as ModelId | undefined;

  if (importedHistory.source === "sharedContext") {
    if (!sessionStore.commitSharedContextImportBundle) {
      throw new ProtocolRequestError(
        -32003,
        "Shared context import requires atomic session storage",
      );
    }
    const messageId = createMessageId(`${params.sessionId}_shared_context`);
    const importedAt = importedHistory.createdAt ?? now;
    const contextId =
      importedHistory.provenance.contextId ?? `legacy-shared-context-${params.sessionId}`;
    const contextStatus = importedHistory.provenance.status ?? "pending";
    await sessionStore.commitSharedContextImportBundle({
      session: {
        id: params.sessionId,
        projectID: projectIdFromDirectory(workspace.workspacePath),
        workspaceID: workspaceIdentity as WorkspaceId | undefined,
        traceID: params.record.traceContext.traceId,
        slug: slugifyImportedSession(params.sessionId),
        directory: workspace.workspacePath,
        path: workspace.workspacePath,
        title: importedHistory.title,
        titleSource: "custom",
        version: params.context.deps.version ?? "0.0.0",
        permission: { mode: params.record.app.getMode() },
        time: { created: importedAt, updated: importedAt },
      },
      contextMessage: {
        info: {
          id: messageId,
          sessionID: params.sessionId,
          role: "user",
          time: { created: importedAt },
          agent: "orvlet-agent",
          // Additional imports are still in the old model Fields, both referring to failure variables and also losing unlinked terms.
          // Shared structural choice contracts with ordinary imports; imports do not require the model to be implemented.
          ...(currentModel ? { modelSelection: currentModel } : {}),
          synthetic: true,
          source: "shared_context",
          visibility: "model-only",
          semantics: {
            origin: "import",
            kind: "shared_context",
            source: "conversation_share",
            uiVisibility: "hidden",
            providerVisibility: "visible",
            transcriptVisibility: "visible",
          },
          metadata: {
            shareId: importedHistory.provenance.shareId,
            contextId,
            sharedContextStatus: contextStatus,
          },
        },
        parts: [
          {
            id: createPartId(`${params.sessionId}_shared_context_text`),
            sessionID: params.sessionId,
            messageID: messageId,
            type: "text",
            text: importedHistory.markdown,
            time: { start: importedAt, end: importedAt },
            metadata: { sharedContext: true },
          },
        ],
      },
      provenance: {
        // session_entry.id It is the key to the entire library (like repair) sqlite-session-store.ts
        // of fork command fact), The old template contains only shareId. The same share Introduction to the second
        // workspace Time to (shareCode, workspaceKey) He’s not gonna get hit again marker Each in itself
        // workspace No conflict is, saveSessionEntry of on conflict(id) The first session
        // provenance Change strapped to the new session, old session shared context The recording silence disappears.
        // Examination: All readings are gone (session_id, type) + data.contextId, There is no place to id and reexamination,
        // The new old id Co-existence is safe and no data transfer is required.
        id: `v4_shared_context_import:${params.sessionId}:${importedHistory.provenance.shareId}`,
        sessionID: params.sessionId,
        type: "v4/shared_context_import",
        time: { created: importedAt, updated: importedAt },
        data: {
          ...importedHistory.provenance,
          contextId,
          status: contextStatus,
        },
      },
    });
    return;
  }

  await sessionStore.createSession({
    id: params.sessionId,
    projectID: projectIdFromDirectory(workspace.workspacePath),
    // The entry session will be immediately after creation resume; It must be dissolved at the moment identity, Avoid recovery when degraded into path isolation.
    workspaceID: workspaceIdentity as WorkspaceId | undefined,
    traceID: params.record.traceContext.traceId,
    slug: slugifyImportedSession(params.sessionId),
    directory: workspace.workspacePath,
    path: workspace.workspacePath,
    title: importedHistory.title?.trim() || "Imported session",
    titleSource: "custom",
    version: params.context.deps.version ?? "0.0.0",
    permission: {
      mode: params.record.app.getMode(),
    },
    time: {
      created: createdAt,
      updated: Math.max(createdAt, updatedAt),
    },
  });

  const removedMessageCount = await removePreviousImportedSessionHistory({
    sessionStore,
    sessionId: params.sessionId,
    source: importedHistory.source,
  });
  let lastUserMessageId: MessageId | undefined;
  let lastImportedMessageTimestamp = createdAt - 1;
  for (const [index, message] of importedHistory.messages.entries()) {
    const rawTimestamp = message.timestamp ?? createdAt + index;

    // sessionStore by time_created Read the message, if assistant the time precedes user,
    // UI Show import session as assistant on top, user The import boundary is set in number order,
    // Just before writing the booklet, put the time point to a single-sign up, keeping the message content and roles unchanged.
    const timestamp =
      rawTimestamp > lastImportedMessageTimestamp ? rawTimestamp : lastImportedMessageTimestamp + 1;
    lastImportedMessageTimestamp = timestamp;
    const messageId = createMessageId(`${params.sessionId}_import_${index}`);
    if (message.role === "user") {
      lastUserMessageId = messageId;
      await sessionStore.saveMessage({
        id: messageId,
        sessionID: params.sessionId,
        role: "user",
        time: { created: timestamp },
        agent: "orvlet-agent",
        ...(currentModel ? { modelSelection: currentModel } : {}),
        metadata: { migrationSource: importedHistory.source },
      });
    } else {
      await sessionStore.saveMessage({
        id: messageId,
        sessionID: params.sessionId,
        role: "assistant",
        time: { created: timestamp, completed: timestamp },
        parentID:
          lastUserMessageId ?? createMessageId(`${params.sessionId}_import_parent_${index}`),
        ...(currentModel ? { modelId, providerId } : {}),
        mode: params.record.app.getMode(),
        agent: "orvlet-agent",
        path: {
          cwd: workspace.workspacePath,
          root: workspace.workspacePath,
        },
        cost: 0,
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        finish: "stop",
      });
    }
    await sessionStore.savePart({
      id: createPartId(`${params.sessionId}_import_${index}_text`),
      sessionID: params.sessionId,
      messageID: messageId,
      type: "text",
      text: message.content,
      time: { start: timestamp, end: timestamp },
      metadata: { migrationSource: importedHistory.source },
    });
  }

  params.context.logger?.info("Orvlet Protocol imported history persisted", {
    event: "orvlet_protocol.session_import.persisted",
    messageCount: importedHistory.messages.length,
    module: "bootstrap.orvlet_protocol",
    removedMessageCount,
    sessionId: params.sessionId,
    source: importedHistory.source,
    workspaceKey: workspace.workspaceKey,
    workspacePath: workspace.workspacePath,
  });
}

/**
 * Writes an imported history to the session store and resumes the session from it, so the import is
 * a real session from the start. Resuming restores the model from the session's stored choice; the
 * requested model and thought level were set before the session existed in the store and were not
 * saved, so they are applied again here. Without this an imported task (task bundle, Claude Code or Codex session) opens
 * with no model instead of the window's default (specs/task-bundles.md).
 */
export async function persistImportedHistoryAndResume(params: {
  context: OrvletProtocolAgentServerContext;
  record: OrvletProtocolSessionRecord;
  sessionId: SessionId;
  createParams: OrvletSessionCreateParams;
  initialModel?: ModelSelection;
  initialThoughtLevel?: string;
}): Promise<void> {
  const { record, initialModel } = params;
  await persistImportedSessionHistory(params);
  await record.app.resume();
  record.stateRevision++;
  if (!initialModel) return;
  await runSessionModelConfigMutation(record.app, async () => {
    await record.app.setModel(formatProtocolModelSelection(initialModel));
    const thoughtLevel = resolveSupportedAppThoughtLevel(record.app, params.initialThoughtLevel);
    if (thoughtLevel) await record.app.setThoughtLevel(thoughtLevel);
  });
  record.stateRevision++;
}

export async function createSession(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  trace?: OrvletProtocolTrace,
) {
  const scheduledParams = parseParams(orvletSessionCreateParamsSchema, rawParams);
  if (scheduledParams.scheduledTask) {
    if (!context.deps.sessionStore || !scheduledParams.model || scheduledParams.sessionId !== scheduledParams.scheduledTask.taskId || scheduledParams.agentProfile || scheduledParams.importedHistory) throw new Error("Invalid scheduled task reservation request.");
    return withScheduledTaskOwner(context,scheduledParams.sessionId,async()=>{
      await ensureScheduledTaskRecord({store:context.deps.sessionStore!,reservation:scheduledParams.scheduledTask!,workspace:scheduledParams.workspace,model:scheduledParams.model!,mode:scheduledParams.mode,version:context.deps.version ?? "unknown"});
      // The persisted owner is authoritative. readSession cannot activate a cold runtime.
      return resumeSession(context, {sessionId:scheduledParams.sessionId});
    });
  }
  return createSessionWithProjection(context, rawParams, trace, async (record) => {
    const result = await snapshotWithDiagnostics(context, record);
    return {
      value: result.snapshot,
      phaseDurationsMs: result.phaseDurationsMs,
      messageCount: result.snapshot.messages.length,
    };
  });
}

/** V4 Creating only needs record; Don’t be for throwing legacy snapshot Compulsory analysis of the empty model. */
export async function createSessionRecordForV4(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  return createSessionWithProjection(context, rawParams, undefined, async (record) => ({
    value: { sessionId: record.app.sessionId },
  }));
}

async function createSessionWithProjection<T>(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  trace: OrvletProtocolTrace | undefined,
  project: (
    record: OrvletProtocolSessionRecord,
  ) => Promise<{ value: T; phaseDurationsMs?: SnapshotPhaseDurationsMs; messageCount?: number }>,
): Promise<T> {
  const params = parseParams(orvletSessionCreateParamsSchema, rawParams);
  const startedAt = Date.now();
  if (params.sessionId && !params.importedHistory) {
    // Normal session/create If external designation is permitted id, will cover context.sessions in active record,
    // causing running session to take over, runtime Disappearance or follow-up setModel/sendPrompt The wrong routing.
    throw new ProtocolRequestError(
      -32602,
      "sessionId is only supported for imported history creates",
    );
  }
  const sessionId = (params.sessionId ?? createSessionId()) as SessionId;
  const workspace = params.workspace;
  context.logger?.info("Orvlet Protocol session/create started", {
    event: "orvlet_protocol.session_create.started",
    hasInitialModel: params.model !== undefined,
    hasInitialThoughtLevel: params.thoughtLevel !== undefined,
    inboundTraceId: trace?.traceId,
    module: "bootstrap.orvlet_protocol",
    persistence: params.persistence,
    sessionId,
    status: "started",
    workspaceKey: workspace.workspaceKey,
    workspacePath: workspace.workspacePath,
  });
  const recordStartedAt = Date.now();
  const record = await materializeSessionRecord(
    context,
    { ...params, workspace },
    sessionId,
    false,
    { kind: "host" },
    trace,
  );
  const recordCreateDurationMs = Date.now() - recordStartedAt;
  context.assertServing?.();
  context.sessions.set(sessionId, record);
  markSessionRuntimeReady(context, sessionId);
  let setInitialModelDurationMs: number | undefined;
  let setInitialThoughtLevelDurationMs: number | undefined;
  let snapshotDurationMs = 0;
  let snapshotPhaseDurationsMs: SnapshotPhaseDurationsMs | undefined;
  const initialModel = params.model;
  const initialThoughtLevel = params.thoughtLevel;
  try {
    await runSessionModelConfigMutation(record.app, async () => {
      if (initialModel) {
        const setInitialModelStartedAt = Date.now();
        await record.app.setModel(formatProtocolModelSelection(initialModel));
        setInitialModelDurationMs = Date.now() - setInitialModelStartedAt;
        record.stateRevision++;
      }
      const supportedInitialThoughtLevel = resolveSupportedAppThoughtLevel(
        record.app,
        initialThoughtLevel,
      );
      if (supportedInitialThoughtLevel) {
        // app The default model is accepted/Thinking the depth of sustainability, session/create It will be clearly entered thoughtLevel.
        // Workspace Preferences must persistence read: read-only Agent The memory will lose the user’s last choice after re-starting.
        const setInitialThoughtLevelStartedAt = Date.now();
        await record.app.setThoughtLevel(supportedInitialThoughtLevel);
        setInitialThoughtLevelDurationMs = Date.now() - setInitialThoughtLevelStartedAt;
        record.stateRevision++;
      } else if (initialThoughtLevel) {
        // workspace default thoughtLevel Maybe from the previous model session In the event of a different model,
        // You can’t put the unsupported file hard runtime, Otherwise the creation stage will be thrown Unsupported reasoning effort.
        context.logger?.warn("Orvlet Protocol session/create skipped unsupported thought level", {
          event: "orvlet_protocol.session_create.thought_level_skipped",
          module: "bootstrap.orvlet_protocol",
          requestedThoughtLevel: initialThoughtLevel,
          sessionId,
          supportedThoughtLevels: record.app.listThoughtLevels(),
          workspaceKey: workspace.workspaceKey,
          workspacePath: workspace.workspacePath,
        });
      }
    });
    await acceptTaskCreation(context.deps.sessionStore, record.app.runtime, sessionId, record.traceContext.traceId, params);
    if (params.importedHistory) {
      await persistImportedHistoryAndResume({
        context,
        record,
        sessionId,
        createParams: params,
        ...(initialModel ? { initialModel } : {}),
        ...(initialThoughtLevel ? { initialThoughtLevel } : {}),
      });
    }
    const snapshotStartedAt = Date.now();
    const createdSnapshotResult = await project(record);
    const createdSnapshot = createdSnapshotResult.value;
    snapshotPhaseDurationsMs = createdSnapshotResult.phaseDurationsMs;
    snapshotDurationMs = Date.now() - snapshotStartedAt;
    context.logger?.info("Orvlet Protocol session/create completed", {
      durationMs: Date.now() - startedAt,
      event: "orvlet_protocol.session_create.completed",
      hasInitialModel: initialModel !== undefined,
      hasInitialThoughtLevel: initialThoughtLevel !== undefined,
      messageCount: createdSnapshotResult.messageCount,
      module: "bootstrap.orvlet_protocol",
      persistence: params.persistence,
      recordCreateDurationMs,
      rootTraceId: record.traceContext.traceId,
      sessionId,
      setInitialModelDurationMs,
      setInitialThoughtLevelDurationMs,
      snapshotPhaseDurationsMs,
      snapshotDurationMs,
      status: "completed",
      workspaceKey: workspace.workspaceKey,
      workspacePath: workspace.workspacePath,
    });
    return createdSnapshot;
  } catch (error) {
    context.logger?.warn("Orvlet Protocol session/create failed", {
      durationMs: Date.now() - startedAt,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "orvlet_protocol.session_create.failed",
      module: "bootstrap.orvlet_protocol",
      persistence: params.persistence,
      recordCreateDurationMs,
      rootTraceId: record.traceContext.traceId,
      sessionId,
      setInitialModelDurationMs,
      setInitialThoughtLevelDurationMs,
      snapshotPhaseDurationsMs,
      snapshotDurationMs,
      status: "failed",
      workspaceKey: workspace.workspaceKey,
      workspacePath: workspace.workspacePath,
    });
    // draft Create the model that the user will use the last time chosen as a start seed.
    // If the model has been deleted, it fails record cannot stay context.sessions:
    // followed workspace Continue to read this semi-initiation app, Create a model/Think about the archive.
    record.unsubscribe?.();
    // v4 Trail: The creation period is ingest The event will be constructed inertively publisher, The failure to clean up is recycled.
    // dispose Before the registration is deleted, guarantee session.removed can bring workspaceId to push.
    context.v4Gateway?.disposeSession(sessionId);
    context.sessions.delete(sessionId);
    try {
      await record.app.close?.();
    } catch {
      // Preserve the original create Causes of failure; close Just cleanse the semi-start runtime of best-effort The movement.
    }
    // memory event store by record to release.
    await record.eventStore.deleteSession(sessionId as SessionId).catch(() => undefined);
    throw error;
  }
}

interface ActivatedSessionForResume {
  record: OrvletProtocolSessionRecord;
  knownSession?: SessionInfo;
  /** Only for this time V4 hydration, Not to write record or through request cache. */
  persistedMessages?: MessageWithParts[];
}

/**
 * Only recovering session runtime The life cycle, without any materializing of the protocol.
 *
 * V4 Cold re-use of past resumeSession, Although the return value will be thrown directly, it will still be for a big history
 * Building a complete legacy snapshot. runtime Activate and legacy There are two responsibilities; there is a reservation
 * snapshot The previous original order and side effects, V4 Then use your own durable projection The water.
 */
export async function activateSessionForResume(
  context: OrvletProtocolAgentServerContext,
  params: OrvletSessionResumeParams,
  options: { reusePersistedMessages?: boolean } = {},
): Promise<ActivatedSessionForResume> {
  const resumeStartedAt = Date.now();
  const activeBeforeWait = context.sessions.has(params.sessionId);
  context.logger?.debug("Orvlet Protocol session resume started", {
    activeBeforeWait,
    event: "orvlet_protocol.session.resume_started",
    hasSessionStore: Boolean(context.deps.sessionStore),
    module: "bootstrap.orvlet_protocol",
    sessionId: params.sessionId,
  });
  // Activate the door again: the session The capacity is activated ( app.close The end is not completed (when waiting first,
  // Avoid the new old app to the same session Resources are wrong reading. no in-flight Return immediately.
  await context.sessionResidentPool?.waitForDeactivation(params.sessionId);
  await getSessionLifecycle(context).waitForStop(params.sessionId);
  const existing = context.sessions.get(params.sessionId);
  if (existing) {
    if (params.workspace && (params.workspace.workspaceIdentity?.trim() || params.workspace.workspacePath) !== (existing.workspace.workspaceIdentity?.trim() || existing.workspace.workspacePath)) throw new ProtocolRequestError(-32602, "The task belongs to another workspace; the source binding is stale.");
    return { record: existing };
  }
  let session = await getPersistedSession(context, params.sessionId);
  if (!session) {
    // Diagnosis: Cold recovery only comes here when the persistence record does not exist; the wrong text alone cannot be reconciled
    // readSession of “ runtime Not yet active” distinction, so put the two layers of state and waiting time together.
    context.logger?.warn("Orvlet Protocol session resume found no persisted record", {
      activeBeforeWait,
      activeSessionCount: context.sessions.size,
      durationMs: Math.max(0, Date.now() - resumeStartedAt),
      event: "orvlet_protocol.session.resume_persisted_missing",
      hasSessionStore: Boolean(context.deps.sessionStore),
      module: "bootstrap.orvlet_protocol",
      sessionId: params.sessionId,
    });
    throw new ProtocolRequestError(
      orvletProtocolErrorCodes.sessionUnavailable,
      `Session not found: ${params.sessionId}`,
    );
  }
  session = await repairLegacyRemoteSessionWorkspaceForResume(context, session);
  if (
    params.workspace &&
    resolveWorkspaceKey(params.workspace) !==
      (session.workspaceID?.trim() || session.path || session.directory)
  ) {
    throw new ProtocolRequestError(-32602, "The task belongs to another workspace; the source binding is stale.");
  }
  // A local task imported from another agent's conversation picks up that conversation's new entries
  // before its history is read (specs/imported-agent-chat-sync-v153-row-1395.md). Remote sessions
  // never: a path alone does not identify the source.
  if (!session.workspaceID?.trim() && context.deps.refreshImportedSession) {
    try {
      const outcome = await context.deps.refreshImportedSession({ sessionId: params.sessionId, directory: session.directory });
      if (outcome === "refreshed") session = (await getPersistedSession(context, params.sessionId)) ?? session;
    } catch (error) {
      context.logger?.warn("Imported conversation refresh needs review; the saved task was preserved", {
        event: "orvlet_protocol.session_resume.import_refresh_refused",
        module: "bootstrap.orvlet_protocol",
        sessionId: params.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const workspace = params.workspace ?? buildPersistedSessionWorkspaceRef(session);
  let persistedMessages = await readPersistedSessionMessages(context, params.sessionId);
  const mode = derivePersistedSessionMode(persistedMessages);
  // shell Set changes only to new ones session In effect; Cold recovery must be used when created
  // Bash shell The Photo. runtime.resumeFromStore I’ll read the picture; here I’m not responsible
  // resume The present request settings Return to the old session.
  const record = await materializeSessionRecord(
    context,
    {
      ...params,
      mode,
      // The model is only App Single direction of migration/current entry Recover, not to use the first message or calling party hint Building one choice.
      model: undefined,
      ...(session.parentID ? { parentSessionId: String(session.parentID) } : {}),
      // resume I’ve thrown away the persistence taskType, createRecord Returning to the lack of state
      // "interactive". So was resume of workflow_child / subagent_child Session adopted
      // isTaskListSessionType The screening, by getSessionWorkspaceId Escaped in sessions-index,
      // desktop the task list adds workflow actor actor#N@k"Fake task, task index synchronizer will also be
      // Repeat to them session/resume. fork The road is always with me taskType, It must be brought the same.
      taskType: session.taskType,
      workspace,
    },
    params.sessionId as SessionId,
    true,
    { kind: "host" },
    session.traceID ? { traceId: session.traceID } : undefined,
  );
  // createRecord the createdAt/updatedAt writing to death Date.now() — resume old session
  // will give sessions-index Take it as"Just created"Session (Cooperative) hydration Previous Empty Title, Side Bar
  // The first session disappears, disappears"The new task just"). Restore the route store The real time.
  if (session.time?.created) record.createdAt = session.time.created;
  if (session.time?.updated) record.updatedAt = session.time.updated;
  context.assertServing?.();
  context.sessions.set(params.sessionId, record);
  markSessionRuntimeReady(context, params.sessionId);
  const resumeResult = await runSessionModelConfigMutation(record.app, async () => {
    const result = options.reusePersistedMessages
      ? await record.app.resume({ persistedMessages })
      : await record.app.resume();
    // Only for the first projection of seeds, containing effective models+The empty file; it is not the second can be executed Runtime The choice.
    record.restoredModelSelection = result.modelSelection;
    return result;
  });
  if (options.reusePersistedMessages && resumeResult.persistedMessagesReloadRequired) {
    persistedMessages = await readPersistedSessionMessages(context, params.sessionId);
  }
  context.logger?.info("Orvlet Protocol session resume completed", {
    activeSessionCount: context.sessions.size,
    durationMs: Math.max(0, Date.now() - resumeStartedAt),
    event: "orvlet_protocol.session.resume_completed",
    module: "bootstrap.orvlet_protocol",
    persistedMessageCount: persistedMessages.length,
    sessionId: params.sessionId,
    traceId: record.traceContext.traceId,
  });
  return {
    knownSession: session,
    record,
    ...(options.reusePersistedMessages ? { persistedMessages } : {}),
  };
}

export async function resumeSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionResumeParamsSchema, rawParams);
  const activated = await activateSessionForResume(context, params);
  return await snapshot(context, activated.record, activated.knownSession);
}

async function repairLegacyRemoteSessionWorkspaceForResume(
  context: OrvletProtocolAgentServerContext,
  session: SessionInfo,
): Promise<SessionInfo> {
  if (session.workspaceID || !context.deps.sessionStore?.repairLegacyRemoteSessionWorkspace) {
    return session;
  }
  const legacyWorkspaceDirectory = session.path ?? session.directory;
  if (session.directory !== legacyWorkspaceDirectory) return session;
  const legacyRemote = resolveLegacyRemoteWorkspace(context, legacyWorkspaceDirectory);
  if (!legacyRemote) return session;

  const repaired = await context.deps.sessionStore.repairLegacyRemoteSessionWorkspace({
    sessionID: session.id,
    projectID: projectIdFromDirectory(legacyRemote.workspacePath),
    legacyWorkspaceDirectory,
    workspaceID: legacyRemote.workspaceIdentity,
    workspacePath: legacyRemote.workspacePath,
  });
  // The atomic repair is back false It remains old directory/path Physical runtime, Finally in mistake cwd
  // It must read the original permanent facts, not to let the existing identity The memory path repair is disguised to have been dissolved.
  const refreshed = await context.deps.sessionStore.getSession(session.id);
  const repairPersisted =
    refreshed?.workspaceID === legacyRemote.workspaceIdentity &&
    refreshed.directory === legacyRemote.workspacePath &&
    refreshed.path === legacyRemote.workspacePath;
  if (!repairPersisted) {
    context.logger?.warn("legacy remote session workspace repair was not persisted", {
      event: "orvlet_protocol.session_resume.legacy_remote_workspace_repair_rejected",
      legacyWorkspaceDirectory,
      legacyWorkspaceIdentity: legacyRemote.workspaceIdentity,
      module: "bootstrap.orvlet_protocol",
      repaired,
      sessionId: session.id,
      workspacePath: legacyRemote.workspacePath,
    });
    throw createCoreError(
      CoreErrorType.SessionCorrupted,
      "Legacy remote session workspace repair was not persisted",
      {
        context: {
          directory: refreshed?.directory ?? session.directory,
          path: refreshed?.path ?? session.path,
          reason: "legacy_remote_session_workspace_repair_rejected",
          sessionId: session.id,
          workspaceIdentity: legacyRemote.workspaceIdentity,
        },
        recoverable: true,
      },
    );
  }
  if (repaired) {
    context.logger?.info("legacy remote session workspace repaired", {
      event: "orvlet_protocol.session_resume.legacy_remote_workspace_repaired",
      legacyWorkspaceDirectory,
      legacyWorkspaceIdentity: legacyRemote.workspaceIdentity,
      module: "bootstrap.orvlet_protocol",
      sessionId: session.id,
      workspacePath: legacyRemote.workspacePath,
    });
  }
  // Core resumeFromStore Re-read the book; NULL identity Repair must first be permanent, not only change bootstrap the memory value.
  return refreshed;
}

function resolveLegacyRemoteWorkspace(
  context: OrvletProtocolAgentServerContext,
  legacyWorkspaceDirectory: string,
): { workspaceIdentity: WorkspaceId; workspacePath: string } | null {
  const currentWorkspacePath = context.deps.cwd ?? process.cwd();
  const direct = parseRemoteWorkspaceIdentity(legacyWorkspaceDirectory);
  if (direct?.kind === "wsl" && direct.workspacePath === currentWorkspacePath) {
    return {
      workspaceIdentity: legacyWorkspaceDirectory as WorkspaceId,
      workspacePath: direct.workspacePath,
    };
  }

  const identityPrefix = currentWorkspacePath === "/" ? "/" : `${currentWorkspacePath}/`;
  if (!legacyWorkspaceDirectory.startsWith(identityPrefix)) return null;
  const embeddedIdentity = legacyWorkspaceDirectory.slice(identityPrefix.length);
  const embedded = parseRemoteWorkspaceIdentity(embeddedIdentity);
  if (
    embedded?.kind !== "wsl" ||
    `${identityPrefix}${embeddedIdentity}` !== legacyWorkspaceDirectory ||
    embedded.workspacePath !== currentWorkspacePath
  ) {
    return null;
  }

  // Only accept the present app-server cwd Directly drawn accurate shapes, not unclean searches in any way remote: the pre-sign.
  return {
    workspaceIdentity: embeddedIdentity as WorkspaceId,
    workspacePath: embedded.workspacePath,
  };
}

export async function listSessions(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionListParamsSchema, rawParams ?? {});
  const store = context.deps.sessionStore;
  const requestedWorkspaceKey = params.workspace ? resolveWorkspaceKey(params.workspace) : undefined;
  // Explicit IDs read persisted identity directly for Host index repair without activating runtimes.
  const stored = (
    params.sessionIds
      ? await Promise.all(params.sessionIds.map((id) => store?.getSession(id as SessionId) ?? null))
      : store
        ? await store.listSessions({
            directory: params.workspace?.workspacePath,
            ...(params.workspace
              ? {
                  workspaceID: (params.workspace.workspaceIdentity?.trim() || null) as
                    | WorkspaceId
                    | null,
                }
              : {}),
            ...(params.traceId ? { traceID: params.traceId as never } : {}),
            includeArchived: params.includeArchived,
            limit: params.limit ?? 50,
            taskTypes: [...TASK_LIST_SESSION_TYPES],
          })
        : []
  ).filter((session): session is SessionInfo => {
    if (!session) return false;
    return (
      (!params.traceId || session.traceID === params.traceId) &&
      (params.includeArchived || session.time.archived === undefined) &&
      (!requestedWorkspaceKey ||
        (session.workspaceID?.trim() || session.path || session.directory) === requestedWorkspaceKey)
    );
  });
  // Temporary chats are never listed (specs/temporary-chat.md).
  const temporaryIds = await listRememberedTemporarySessionIds(
    resolveTemporarySessionStorageRoot(context.deps.env),
  );
  const accepted = params.creationOperation
    ? (await Promise.all(stored.map(async (session) =>
        await matchesTaskCreation(store, session, params.creationOperation!) ? session : null)))
        .filter((session): session is SessionInfo => session !== null)
    : stored;
  const listed = accepted.filter((session) => !temporaryIds.has(String(session.id)));
  const storedIds = new Set(listed.map((session) => String(session.id)));
  const sessions = listed.map((session) =>
    mapSessionInfo({
      session,
      workspace: params.workspace ?? buildPersistedSessionWorkspaceRef(session),
    }),
  );
  if (params.refreshIndex && requestedWorkspaceKey) {
    await context.v4Gateway?.refreshStoredSessionsInWorkspaceIndex(
      requestedWorkspaceKey,
      listed.map((session) => String(session.id)),
    );
  }
  if (params.sessionIds || params.creationOperation) return { sessions };
  for (const record of context.sessions.values()) {
    if (params.traceId && record.traceContext.traceId !== params.traceId) continue;
    if (record.persistence === "deferred") continue;
    if (record.temporary === true) continue;
    if (!isTaskListSessionType(record.taskType)) continue;
    if (storedIds.has(record.app.sessionId)) continue;
    if (requestedWorkspaceKey && requestedWorkspaceKey !== resolveWorkspaceKey(record.workspace))
      continue;
    sessions.push(
      mapSessionInfo({
        app: record.app,
        workspace: record.workspace,
        taskType: record.taskType,
        parentSessionId: record.parentSessionId,
      }),
    );
  }
  return { sessions };
}

export async function listSessionSubagents(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  persistedMessages?: MessageWithParts[],
) {
  const params = parseParams(orvletSessionSubagentsParamsSchema, rawParams ?? {});
  const store = context.deps.sessionStore;
  const liveParent = context.sessions.get(params.sessionId);
  if (!store) {
    return {
      revision: liveParent?.stateRevision ?? 0,
      childSessionIds: [],
      running: [],
      ended: { total: 0, items: [] },
    };
  }

  const parentSession = await store.getSession(params.sessionId as SessionId);
  if (!parentSession) {
    // The diagnosis: hydrate The seed will be reused by the submission to be read; if task index/previous ACP task It remains ineffective ID,
    // Here will be packed the “Sustainable Record No” to v4.hydrate, The call stage must be recorded, not just the wrong text.
    context.logger?.warn("Orvlet Protocol session subagents has no persisted parent", {
      activeSessionCount: context.sessions.size,
      activeSession: Boolean(liveParent),
      event: "orvlet_protocol.session.persisted_missing",
      module: "bootstrap.orvlet_protocol",
      operation: "session_subagents",
      sessionId: params.sessionId,
    });
    throw new ProtocolRequestError(
      orvletProtocolErrorCodes.sessionUnavailable,
      `Session not found: ${params.sessionId}`,
    );
  }
  const messages = persistedMessages ?? (await store.messages({ sessionID: parentSession.id }));
  const parentEvents = liveParent
    ? await liveParent.eventStore.getEvents(parentSession.id).catch(() => [])
    : [];
  const childSessionIds = collectSubagentChildSessionIds(parentSession, messages, parentEvents);
  const childEntries = await Promise.all(
    childSessionIds.map(async (childSessionId) => {
      const childSession = await store.getSession(childSessionId as SessionId);
      if (!childSession || childSession.taskType !== "subagent_child") return null;
      const childMessages = await store.messages({
        sessionID: childSession.id,
      });
      const liveChild = context.sessions.get(childSessionId);
      const childProjection = liveChild
        ? await liveChild.app.runtime.getProjection().catch(() => undefined)
        : undefined;
      return { childMessages, childProjection, childSession, childSessionId };
    }),
  );
  const persistedChildren = childEntries.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null,
  );
  const parentProjection = liveParent
    ? await liveParent.app.runtime.getProjection().catch(() => undefined)
    : undefined;
  const projection = projectSessionSubagents({
    revision: liveParent?.stateRevision ?? parentSession.time.updated,
    parentSession,
    messages,
    childSessionsById: new Map(
      persistedChildren.map((entry) => [entry.childSessionId, entry.childSession]),
    ),
    childMessagesById: new Map(
      persistedChildren.map((entry) => [entry.childSessionId, entry.childMessages]),
    ),
    childProjectionsById: new Map(
      persistedChildren.flatMap((entry) =>
        entry.childProjection ? [[entry.childSessionId, entry.childProjection]] : [],
      ),
    ),
    ...(parentProjection ? { parentProjection } : {}),
    ...(parentEvents.length > 0 ? { parentEvents } : {}),
  });
  const ended = paginateEndedSubagents(projection.ended, {
    cursor: params.endedCursor,
    limit: params.endedLimit,
  });
  return {
    revision: projection.revision,
    childSessionIds: persistedChildren.map((entry) => entry.childSessionId),
    running: projection.running,
    ended: {
      total: projection.ended.length,
      items: ended.items,
      ...(ended.nextCursor ? { nextCursor: ended.nextCursor } : {}),
    },
  };
}

const APP_USAGE_RANGE_DAYS: Record<string, number> = { "7d": 7, "30d": 30 };

export async function getUsageStats(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletUsageStatsParamsSchema, rawParams ?? {});
  const timeZone = params.timeZone ?? "UTC";
  const until = Date.now();
  const tzOffsetMs = resolveTzOffsetMs(timeZone, until);
  const rangeDays = APP_USAGE_RANGE_DAYS[params.range] ?? 30;
  const since = params.range === "all" ? 0 : until - rangeDays * 86_400_000;
  const buildOptions = {
    range: params.range,
    timeZone,
    tzOffsetMs,
    generatedAt: until,
    since,
    until,
  };

  // SessionStorePort and UsageStorePort It’s a separate interface, but it’s real store to accomplish both;
  // The followers core/usage-observability . Read-only aggregate methods when running.
  const usageStore = context.deps.sessionStore as Partial<UsageStorePort> | undefined;
  if (!usageStore?.queryAppUsage) {
    // none usage store (Not to happen): return the empty fast picture instead of putting a mistake, easy to UI Showing the empty.
    return buildAppUsageSnapshot(
      {
        totals: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          modelRequestCount: 0,
          modelErrorCount: 0,
          avgTimeToFirstTokenMs: null,
          costUsd: null,
          unpricedTokens: 0,
        },
        turnTotals: {
          totalSessions: 0,
          totalTurns: 0,
          avgTurnDurationMs: null,
          longestSessionMs: 0,
        },
        toolTotals: { toolCallCount: 0, toolErrorCount: 0 },
        models: [],
        projects: [],
        tools: [],
        topTasks: [],
        days: [],
        dayModels: [],
      },
      buildOptions,
    );
  }

  const result = await usageStore.queryAppUsage({ since, until, tzOffsetMs });
  return buildAppUsageSnapshot(result, buildOptions);
}

export async function readSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionReadParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, {
    deliveryKind: params.deliveryKind,
    operation: "session_read",
  });
  record.deliveryKind = params.deliveryKind ?? record.deliveryKind;
  return await snapshot(context, record, undefined, {
    messageLimit: params.messageLimit,
    modelAvailability: "current",
  });
}

/**
 * V4 Cold recovery usage Short Reading: Repeated legacy snapshot of meter Calculate, but not display the full protocol.
 */
export async function readSessionContextUsage(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  persistedMessages?: MessageWithParts[],
) {
  const record = context.sessions.get(sessionId);
  if (!record) return undefined;
  const [resolvedPersistedMessages, session, events] = await Promise.all([
    persistedMessages ?? readSessionMessages(context, record),
    getPersistedSession(context, sessionId),
    record.eventStore.getEvents(sessionId as SessionId),
  ]);
  // preserve legacy buildSessionSnapshot fetch order: establish persisted facts first, then read runtime
  // projection. Start with the first subscription if matched ModelComplete/rewind, Not to read short projection
  // Create new cross-water portfolio in advance to parallel stages.
  const projection = await record.app.runtime.getProjection();
  const messages = projectActiveSessionMessages(
    resolvedPersistedMessages,
    session,
    events.filter((event) => event.type === SessionEventType.RewindTriggered),
  );
  return resolveSessionContextUsage({
    messages,
    persistedContextUsageBreakdownEvents: events,
    projection,
  });
}

export async function readMessages(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionMessagesParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  const allMessages = await readActiveSessionMessages(context, record);
  const afterMessageIndex = params.afterMessageId
    ? allMessages.findIndex((message) => String(message.info.id) === params.afterMessageId)
    : -1;
  const messages = afterMessageIndex >= 0 ? allMessages.slice(afterMessageIndex + 1) : allMessages;
  // Map to the protocol shape (messageId/sessionId, no storage-only fields), exactly like the session
  // snapshot does: the Host validates this result with the strict protocol message schema.
  return {
    messages: (params.limit ? messages.slice(-params.limit) : messages).map(mapMessageWithParts),
  };
}

export async function readEvents(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionEventsParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  return {
    events: await readProtocolSessionEvents(context, record, record.deliveryKind, {
      afterSeq: params.afterSeq,
      limit: params.limit,
    }),
  };
}

export async function subscribeSession(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletSessionSubscribeParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  record.deliveryKind = params.deliveryKind;
  // Compatible protection: old replayable No flow unsubscribe RPC. Only real records subscribe,
  // No reuse will be made session/read Written by deliveryKind, Avoid regular reading permanent stop resident and recycling.
  record.legacyStreamSubscribed = true;
  const events =
    params.afterSeq === undefined
      ? []
      : await readProtocolSessionEvents(context, record, record.deliveryKind, {
          afterSeq: params.afterSeq,
        });
  return {
    eventSeq: await getProtocolEventSeq(context, record, record.deliveryKind),
    events,
    sessionId: params.sessionId,
    snapshot: params.includeSnapshot
      ? await snapshot(context, record, undefined, {
          modelAvailability: "current",
        })
      : undefined,
  };
}

export async function sendPrompt(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionSendParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  // legacy Input entrance must also hold sub-agent read-only and not bypass V4 User enters access.
  if (record.taskType === "subagent_child") {
    throw new ProtocolRequestError(-32010, "Subagent sessions are read-only", {
      reasonCode: "guard.subagentReadOnly",
    });
  }
  assertExpectedRevision(record, params.expectedRevision);
  assertExpectedProviderRevision(context, record, params.expectedProviderRevision);
  if (record.activeAbortController) {
    context.logger?.warn("Orvlet Protocol session/send rejected: active prompt exists", {
      inputId: params.inputId,
      queryId: params.queryId,
      sessionId: params.sessionId,
      textLength: params.content.length,
      workspacePath: record.workspace.workspacePath,
    });
    throw new ProtocolRequestError(-32010, "A prompt is already running for this session");
  }
  if (record.restoreWarning) {
    throw new ProtocolRequestError(-32031, record.restoreWarning.message, {
      code: record.restoreWarning.type,
      sessionId: record.app.sessionId,
      workspace: record.workspace,
    });
  }
  await ensureSessionModelAvailableForNextTurn(context, record);
  if (record.persistence === "deferred") {
    // Not sent before draft session Not in two sqlite; When the user really sends the first message,
    // Upgrading it to normal session, Let the following list/syncer/task index Treated according to real tasks.
    record.persistence = "immediate";
  }
  const abortController = new AbortController();
  record.activeAbortController = abortController;
  context.logger?.info("Orvlet Protocol session/send accepted", {
    attachmentCount: params.attachments?.length ?? 0,
    inputId: params.inputId,
    queryId: params.queryId,
    sessionId: params.sessionId,
    textLength: params.content.length,
    workspacePath: record.workspace.workspacePath,
  });
  const inputId = params.inputId ?? (params.modelSelection ? crypto.randomUUID() : undefined);
  // The old carrier is the same canonical intent Fix this choice, not change it first Session. Only borrowed here
  // Public metadata The Constructor (not V4 ACK/Opening of the entrance; no V4 admission The number is worthwhile 0.
  const intent =
    params.modelSelection && inputId
      ? inputIntentMetadata(
          {
            commandId: inputId,
            clientId: "legacy-session-send",
            sessionId: params.sessionId,
            type: "sendText",
            payload: {},
            issuedAt: Date.now(),
          },
          {
            text: params.content,
            requestedDelivery: "startNow",
            modelSelection: params.modelSelection,
          },
        )
      : undefined;
  void runWithSessionResidencyFinalization(record, () =>
    runPromptTurnInBackground(context, record, {
      abortController,
      attachments: params.attachments,
      browserAmbientContext: params.browserAmbientContext,
      inputId,
      intent,
      modelExecution: params.modelExecution
        ? createModelExecutionContext(params.modelExecution)
        : undefined,
      queryId: (params.queryId ?? inputId) as QueryId | undefined,
      content: params.content,
      ...(params.automationId ? { automationId: params.automationId } : {}),
      toolDenylist: params.toolDenylist,
    }),
  ).catch(() => {
    // The Background turn The mistake passes through the state/Incident flow down level report; here is the bottom of the prevention process appearing unhandled rejection.
  });
  // session/send is purely a "send user input" protocol request and cannot synchronously block on the completion of the full model turn.
  // Synchronizing waiting for the head token/The whole round will be over 30s The request is triggered host timeout, and block the follow session/resume, list Waiting for the agreement.
  // immediately after receiving the entry ACK, The Background turn Continue to pass session event/state.updated push the progress.
  return afterPromptAccepted(context, record, "prompt_started");
}

export async function compactSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionCompactParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  const activeTurn = record.app.runtime.getActiveTurnInfo();
  if (activeTurn?.kind === "compact") {
    // duplicate `/compact` is the same session The above underlying maintenance request; when re-received in the compression should be thrown directly,
    // Not to get into normal prompt/steer The line, nor can render into a failed compression line.
    return {
      response: "",
      snapshot: await snapshot(context, record, undefined, {
        modelAvailability: "current",
      }),
      compact: {
        state: "already_running" as const,
        ...(params.inputId ? { inputId: params.inputId } : {}),
      },
    };
  }
  ensureNoActiveTurn(record, "Cannot compact while a prompt is running");
  if (record.restoreWarning) {
    throw new ProtocolRequestError(-32031, record.restoreWarning.message, {
      code: record.restoreWarning.type,
      sessionId: record.app.sessionId,
      workspace: record.workspace,
    });
  }
  await ensureSessionModelAvailableForNextTurn(context, record);
  const instructions = params.instructions?.trim();
  const command = instructions ? `/compact ${instructions}` : "/compact";
  const abortController = new AbortController();
  // compact The real model requests are performed on the background, but Stop still passed record.activeAbortController to interrupt.
  // If not registered here controller, The model request in the compression will continue to run until the natural end.
  record.activeAbortController = abortController;
  void runWithSessionResidencyFinalization(record, () =>
    runCompactTurnInBackground(context, record, {
      abortController,
      command,
      inputId: params.inputId,
    }),
  ).catch(() => {
    // The Background compact The mistake is passed compact timeline/state.updated Downloads; here is the bottom of defense unhandled rejection.
  });
  record.stateRevision++;
  record.updatedAt = Date.now();
  const acceptedSnapshot = await snapshot(context, record, undefined, {
    modelAvailability: "current",
  });
  emitStateUpdated(context, record, "compact_started", { status: "running" });
  return {
    response: "",
    snapshot: acceptedSnapshot,
    compact: {
      state: "accepted" as const,
      ...(params.inputId ? { inputId: params.inputId } : {}),
    },
  };
}

async function runCompactTurnInBackground(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  params: {
    abortController: AbortController;
    command: string;
    inputId?: string;
  },
): Promise<void> {
  const startedAt = Date.now();
  let mutationReason = "session_compacted";
  context.logger?.info("Orvlet Protocol background compact started", {
    inputId: params.inputId,
    sessionId: record.app.sessionId,
    workspacePath: record.workspace.workspacePath,
  });
  try {
    await record.app.submitPrompt(params.command, {
      abortSignal: params.abortController.signal,
      inputId: params.inputId,
    });
    context.logger?.info("Orvlet Protocol background compact completed", {
      durationMs: Date.now() - startedAt,
      inputId: params.inputId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
  } catch (error) {
    mutationReason = params.abortController.signal.aborted
      ? "session_compact_cancelled"
      : "session_compact_failed";
    context.logger?.warn("Orvlet Protocol background compact failed", {
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      inputId: params.inputId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
  } finally {
    if (record.activeAbortController === params.abortController) {
      // compact It must be released first after the end active lock The broadcast; otherwise queued prompt
      // or followed `/compact` will be ready The border strikes the old controller.
      record.activeAbortController = undefined;
    }
  }
  await afterStateMutation(context, record, mutationReason);
}

export async function goalSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionGoalParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  // /goal It is a target state, not a normal prompt; Except pause External operations allowing execution to turn around the front-end line and pollute the current turn.
  // pause The user is clearly stopped active goal The control command must be able to interrupt the current assistant turn or verifier.
  const goalPauseMayInterruptActiveTurn = params.action === "pause";
  if (!goalPauseMayInterruptActiveTurn) {
    ensureNoActiveTurn(record, "Cannot manage goals while a prompt is running");
  }

  if (
    !record.app.readTarget ||
    !record.app.setTarget ||
    !record.app.updateTargetStatus ||
    !record.app.clearTarget
  ) {
    return {
      response: "Goal management is not available in this client.",
      snapshot: await snapshot(context, record),
      startedTurn: false,
    };
  }

  if (params.action === "show") {
    return {
      response: formatGoalSummary(await record.app.readTarget()),
      snapshot: await snapshot(context, record),
      startedTurn: false,
    };
  }

  if (params.action === "pause") {
    const activeAbortController = record.activeAbortController;
    const target = await record.app.updateTargetStatus("paused");
    if (target && activeAbortController) {
      context.logger?.info("Orvlet Protocol goal pause aborting active turn", {
        inputId: params.inputId,
        sessionId: params.sessionId,
        targetId: target.targetID,
        workspacePath: record.workspace.workspacePath,
      });
      activeAbortController.abort(new Error("Orvlet Protocol goal paused"));
    }
    const snapshotAfterGoal = await afterStateMutation(context, record, "goal_paused");
    return {
      // pause the state control of the movement, UI It has passed through the target and runtime The results are reflected;
      // return "Goal paused Objective..." It will be rendered into a meaningless one assistant Bubble and repeated exposure to the target original.
      response: target ? "" : "No goal to pause.",
      snapshot: snapshotAfterGoal,
      startedTurn: false,
    };
  }

  if (params.action === "resume") {
    const target = await record.app.updateTargetStatus("active");
    if (!target) {
      return {
        response: "No goal to resume.",
        snapshot: await snapshot(context, record),
        startedTurn: false,
      };
    }
    return await continueGoalAfterChange(context, record, {
      inputId: params.inputId,
      reason: "goal_resumed",
      target,
      title: "Goal resumed",
    });
  }

  if (params.action === "clear") {
    const cleared = await record.app.clearTarget();
    const snapshotAfterGoal = await afterStateMutation(context, record, "goal_cleared");
    return {
      response: cleared ? "Goal cleared." : "No goal to clear.",
      snapshot: snapshotAfterGoal,
      startedTurn: false,
    };
  }

  const objective = params.objective?.trim() ?? "";
  if (objective.length === 0) {
    return {
      response:
        params.action === "replace"
          ? "Usage: /goal replace <objective>"
          : "Usage: /goal <objective>",
      snapshot: await snapshot(context, record),
      startedTurn: false,
    };
  }

  // App In the box `/goal The New Goals` It is a new goal that the user expressly submitted; the goal is to continue to demand when it has already a goal
  // replace It will make users think the goal has changed but the database keeps the old goal set Combined to replace the word.
  const replacesExistingGoal =
    params.action === "replace" || Boolean(await record.app.readTarget());

  const target = await record.app.setTarget({ objective, status: "active" });
  return await continueGoalAfterChange(context, record, {
    inputId: params.inputId,
    reason: replacesExistingGoal ? "goal_replaced" : "goal_set",
    target,
    title: "Goal active",
  });
}

export async function forkSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionForkParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  if (record.temporary) {
    throw new ProtocolRequestError(-32010, "A temporary chat cannot be forked.", {
      reasonCode: "guard.forkTemporaryChat",
    });
  }
  ensureNoActiveTurn(record, "Cannot fork while a prompt is running");
  const forkTarget = await resolveForkTarget(context, record, params.target);
  const parentMode = record.app.getMode();
  const parentModel = record.app.getModel();
  const parentThoughtLevel = record.app.getThoughtLevel();
  const fork = await record.app.forkFromCheckpoint({
    sourceCommandId: params.sourceCommandId,
    targetCheckpointId: forkTarget.targetCheckpointId,
    targetMessageId: forkTarget.targetMessageId,
  });
  return await registerForkedSession(context, record, fork, {
    runtimeConfig: {
      mode: parentMode,
      model: parentModel,
      thoughtLevel: parentThoughtLevel,
    },
    inheritLatestTarget: true,
  });
}

/**
 * Completed core copy Only after registration child record. V4 running fork The rest of the life cycle,
 * Not to enter forkSession of active-turn guard / workspace fork; runtimeConfig can be fixed fork the point.
 */
export async function registerForkedSession(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  fork: Awaited<ReturnType<OrvletProtocolSessionRecord["app"]["forkFromCheckpoint"]>>,
  options: {
    runtimeConfig: {
      mode: CollaborationMode;
      model: string;
      thoughtLevel?: string;
      followupMode?: "queue" | "guide";
    };
    inheritLatestTarget: boolean;
  },
) {
  const parentMode = options.runtimeConfig.mode;
  const parentModel = options.runtimeConfig.model;
  const parentThoughtLevel = options.runtimeConfig.thoughtLevel;
  const parentFollowupMode = options.runtimeConfig.followupMode;
  const forkedSession = await getPersistedSession(context, fork.forkedSessionId);
  if (!forkedSession) {
    throw new Error(`Persisted child session not found: ${fork.forkedSessionId}`);
  }
  // A fork keeps its parent's main-agent profile (specs/agent-profiles.md): the fork runtime starts
  // as a resume, which applies only a snapshot stored under its own id.
  await inheritSessionAgentProfile(
    resolveTemporarySessionStorageRoot(context.deps.env),
    record.app.sessionId,
    fork.forkedSessionId,
  );
  // And its recipe limits (specs/recipes.md).
  await inheritSessionRecipeLimits(
    resolveTemporarySessionStorageRoot(context.deps.env),
    record.app.sessionId,
    fork.forkedSessionId,
  );
  // And its permission profile (specs/permission-profiles.md).
  await inheritSessionPermissionProfile(
    resolveTemporarySessionStorageRoot(context.deps.env),
    record.app.sessionId,
    fork.forkedSessionId,
  );
  const forkRecord = await materializeSessionRecord(
    context,
    {
      sessionId: fork.forkedSessionId,
      mode: parentMode,
      // Unbound parent session also allows copying of history; default models cannot be selected or empty strings can be parsed for forks.
      model: optionalModelSelectionFromString(parentModel),
      ...(fork.parentSessionId ? { parentSessionId: fork.parentSessionId } : {}),
      taskType: forkedSession.taskType,
      workspace: record.workspace,
    },
    fork.forkedSessionId as SessionId,
    true,
    { kind: "inherit", parent: record },
  );
  context.assertServing?.();
  context.sessions.set(fork.forkedSessionId, forkRecord);
  markSessionRuntimeReady(context, fork.forkedSessionId);
  await runSessionModelConfigMutation(forkRecord.app, async () => {
    // fork is the branch of the parent session running; new if only copy messages record will be from workspace Recovery of value,
    // So the fork The current model/Models will be covered by the latest default settings. here is resume The pre-profiling parent session setting.
    if (forkRecord.app.getMode() !== parentMode) {
      await forkRecord.app.setMode(parentMode);
      forkRecord.stateRevision++;
    }
    if (parentModel && forkRecord.app.getModel() !== parentModel) {
      await forkRecord.app.setModel(parentModel);
      forkRecord.stateRevision++;
    }
    if (parentThoughtLevel && forkRecord.app.getThoughtLevel() !== parentThoughtLevel) {
      await forkRecord.app.setThoughtLevel(parentThoughtLevel);
      forkRecord.stateRevision++;
    }
    if (parentFollowupMode && parentFollowupMode !== "queue") {
      await forkRecord.app.setFollowupMode(parentFollowupMode);
      forkRecord.stateRevision++;
    }
  });
  if (options.inheritLatestTarget) {
    await inheritForkedSessionTarget(context, record, forkRecord, fork.forkedSessionId);
  }
  await forkRecord.app.resume();
  return {
    forkedSessionId: fork.forkedSessionId,
    parentSessionId: fork.parentSessionId,
    targetMessageId: fork.targetMessageId,
    targetCheckpointId: fork.targetCheckpointId,
    response: fork.response,
    snapshot: await snapshot(context, forkRecord, forkedSession),
  };
}

async function inheritForkedSessionTarget(
  context: OrvletProtocolAgentServerContext,
  parentRecord: OrvletProtocolSessionRecord,
  forkRecord: OrvletProtocolSessionRecord,
  forkedSessionId: string,
) {
  const parentTarget = await parentRecord.app.readTarget();
  if (!parentTarget || !context.deps.sessionStore) {
    return;
  }
  const existingChildTarget = await context.deps.sessionStore.readTarget({
    sessionID: forkedSessionId as SessionId,
  });
  if (existingChildTarget) {
    return;
  }
  if (!context.deps.sessionStore.cloneTargetForFork) {
    return;
  }

  // core fork Now it is copied goal state; bootstrap Only the old app/fake app The bottom.
  // No more setTarget New construction targetId, otherwise verifier timeline will and copied transcript to break.
  await context.deps.sessionStore.cloneTargetForFork({
    sessionID: forkedSessionId as SessionId,
    source: parentTarget,
    status: parentTarget.status,
  });
  forkRecord.stateRevision++;
  forkRecord.updatedAt = Date.now();
}

async function runPromptTurnInBackground(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  params: {
    abortController: AbortController;
    intent?: SendInputOptions["intent"];
    modelExecution?: SendInputOptions["modelExecution"];
    attachments?: unknown[];
    browserAmbientContext?: {
      tabCount: number;
      currentUrl?: string;
    };
    inputId?: string;
    queryId?: QueryId;
    content: string;
    toolDenylist?: readonly string[];
  } & TurnBackgroundAttribution,
): Promise<void> {
  const startedAt = Date.now();
  context.logger?.info("Orvlet Protocol background turn started", {
    inputId: params.inputId,
    queryId: params.queryId,
    sessionId: record.app.sessionId,
    textLength: params.content.length,
    workspacePath: record.workspace.workspacePath,
  });
  let mutationReason = "prompt_completed";
  const previousAutomationId = record.activeAutomationId;
  const activeAutomationId = resolvePromptTurnAutomationId(params);
  const turnToolDisallowlist = buildPromptTurnToolDisallowlist(params, activeAutomationId);
  if (activeAutomationId) {
    // The accessory is still old session/send; automation Sending may be disclosed automationId,
    // but inputId will be retained automation-* runId. Sign up, and avoid CronCreate in connection active
    // The session returns the creation of a time task.
    record.activeAutomationId = activeAutomationId;
  }
  try {
    const admission = await record.app.sendInput(
      {
        attachments: mapProtocolPromptAttachments(params.attachments),
        text: params.content,
      },
      {
        abortSignal: params.abortController.signal,
        intent: params.intent,
        modelExecution: params.modelExecution,
        browserAmbientContext: params.browserAmbientContext,
        inputId: params.inputId,
        queryId: params.queryId,
        ...(params.automationId ? { automationId: params.automationId } : {}),
        // legacy session/send It is also possible to reuse active runtime; Only do port The rejection model is still seen
        // CronCreate, It may change after failure CronDelete. automation turn and cron task Session Follow-up Input
        // Directly from this round provider The tool is removed.
        ...(turnToolDisallowlist ? { toolDisallowlist: turnToolDisallowlist } : {}),
      },
    );
    // admission Not the whole round ends. early cleaning will be lost automation It belongs and Stop controller;
    // ACK has been session/send The back is only real completion Release this round of resources.
    if (admission.kind === "rejected") {
      throw new ProtocolRequestError(-32010, `Prompt admission rejected: ${admission.reason}`);
    }
    if (admission.kind === "started_turn") await admission.completion;
    context.logger?.info("Orvlet Protocol background turn completed", {
      durationMs: Date.now() - startedAt,
      inputId: params.inputId,
      queryId: params.queryId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
  } catch (error) {
    mutationReason = "prompt_failed";
    context.logger?.warn("Orvlet Protocol background turn failed", {
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      inputId: params.inputId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
  } finally {
    if (record.activeAbortController === params.abortController) {
      // prompt_completed/prompt_failed It is down host queue of ready The border.
      // You must be released first active lock Re-enable, otherwise the phone will receive ready immediately after drain will be
      // session/send Refusing to "A prompt is already running for this session".
      record.activeAbortController = undefined;
      context.logger?.info("Orvlet Protocol background turn cleared active controller", {
        durationMs: Date.now() - startedAt,
        inputId: params.inputId,
        sessionId: record.app.sessionId,
        workspacePath: record.workspace.workspacePath,
      });
    }
    record.activeAutomationId = previousAutomationId;
  }
  await afterStateMutation(context, record, mutationReason);
}

function buildPromptTurnToolDisallowlist(
  params: {
    automationId?: string;
    inputId?: string;
    toolDenylist?: readonly string[];
  },
  activeAutomationId = params.automationId,
): readonly string[] | undefined {
  const tools = new Set(params.toolDenylist ?? []);
  if (activeAutomationId) tools.add("CronCreate");
  return tools.size > 0 ? [...tools] : undefined;
}

function resolvePromptTurnAutomationId(params: {
  automationId?: string;
  inputId?: string;
}): string | undefined {
  const explicit = params.automationId?.trim();
  if (explicit) return explicit;
  const inputId = params.inputId?.trim();
  if (!inputId?.startsWith("automation-")) return undefined;
  const separatorIndex = inputId.indexOf(":");
  const automationId = separatorIndex >= 0 ? inputId.slice(0, separatorIndex) : inputId;
  return automationId.length > "automation-".length ? automationId : undefined;
}

async function continueGoalAfterChange(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  params: {
    inputId?: string;
    reason: string;
    target: ProtocolGoalTarget;
    title: string;
  },
) {
  const response = formatGoalChanged(params.title, params.target);
  const isPlanMode = record.app.runtime.getPlanEnabled?.() ?? record.app.getMode?.() === "plan";
  // continueActiveTarget is App The mandatory ability; whether to continue depends only on the current model and whether it is active turn.
  const canContinue = !isPlanMode && !record.activeAbortController;

  if (canContinue) {
    await ensureSessionModelAvailableForNextTurn(context, record);
    const abortController = new AbortController();
    record.activeAbortController = abortController;
    void runWithSessionResidencyFinalization(record, () =>
      runGoalContinuationInBackground(context, record, {
        abortController,
        inputId: params.inputId,
      }),
    ).catch(() => {
      // The Background goal continuation Failure will pass through the state/Reporting of the incident; here is the bottom of the defense unhandled rejection.
    });
  }

  const snapshotAfterGoal = await afterStateMutation(context, record, params.reason);
  return {
    response: isPlanMode ? appendPlanModeGoalContinuationNote(response) : response,
    snapshot: snapshotAfterGoal,
    startedTurn: canContinue,
  };
}

async function runGoalContinuationInBackground(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  params: {
    abortController: AbortController;
    inputId?: string;
  },
): Promise<void> {
  let mutationReason = "goal_continuation_completed";
  try {
    await record.app.continueActiveTarget?.({
      abortSignal: params.abortController.signal,
      inputId: params.inputId,
    });
  } catch {
    mutationReason = "goal_continuation_failed";
  } finally {
    if (record.activeAbortController === params.abortController) {
      // The active lock should be released immediately after the end of the continuation itself; snapshot/command discovery Only a subsequent broadcast
      // If you continue to lock, continuously `/goal` You will be misunderstood as active turn.
      record.activeAbortController = undefined;
    }
  }
  await afterStateMutation(context, record, mutationReason);
}

export async function stopSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionStopParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  const hadActivePrompt = Boolean(record.activeAbortController);
  let pausedTarget: ProtocolGoalTarget | null = null;
  context.logger?.info("Orvlet Protocol session/stop received", {
    hadActivePrompt,
    sessionId: params.sessionId,
    workspacePath: record.workspace.workspacePath,
  });
  if (hadActivePrompt) {
    pausedTarget = await pauseActiveGoalForSessionStop(context, record, {
      sessionId: params.sessionId,
    });
  }
  record.activeAbortController?.abort(new Error("Orvlet Protocol session stopped"));
  if (pausedTarget) {
    await afterStateMutation(context, record, "session_stop_goal_paused");
  }
  return {};
}

async function pauseActiveGoalForSessionStop(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  params: { sessionId: string },
): Promise<ProtocolGoalTarget | null> {
  if (!record.app.readTarget || !record.app.updateTargetStatus) {
    return null;
  }
  const target = await record.app.readTarget();
  if (!target || target.status !== "active") {
    return null;
  }

  try {
    // Stop only abort controller The time, goal verifier If not received in time abort,
    // It will still be held in the team stopRequested in the case of preservation active goal, The follow-up team cannot drain.
    const pausedTarget = await record.app.updateTargetStatus("paused");
    if (pausedTarget) {
      context.logger?.info("Orvlet Protocol session/stop paused active goal", {
        sessionId: params.sessionId,
        targetId: pausedTarget.targetID,
        workspacePath: record.workspace.workspacePath,
      });
    }
    return pausedTarget;
  } catch (error) {
    context.logger?.warn("Orvlet Protocol session/stop failed to pause active goal", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: params.sessionId,
      targetId: target.targetID,
      workspacePath: record.workspace.workspacePath,
    });
    return null;
  }
}

export async function cancelBackgroundTask(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletSessionCancelBackgroundTaskParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  context.logger?.info("Orvlet Protocol session/cancelBackgroundTask received", {
    sessionId: params.sessionId,
    taskId: params.taskId,
    workspacePath: record.workspace.workspacePath,
  });

  if (!record.app.cancelBackgroundTask) {
    throw new ProtocolRequestError(
      -32031,
      "Background task cancellation is not supported by this session runtime",
      {
        sessionId: params.sessionId,
        taskId: params.taskId,
      },
    );
  }

  const result = await record.app.cancelBackgroundTask(params.taskId);
  // The Background bash Cancellation is a change of mode, not going through normal prompt The final.
  // immediately after cancellation state.updated, Let the table continuous and the phone replayable Through each one snapshot Frontiers are updated.
  await afterStateMutation(context, record, "background_task_cancelled");
  return result;
}

export async function setModel(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionSetModelParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  await runSessionModelConfigMutation(record.app, async () => {
    // Complete Session Configuration command cannot be lost through the identity string reasoning; by Shared setter The atomic test/to preserve.
    await record.app.setModel(params.model);
  });
  return await afterStateMutation(context, record, "model_changed");
}

export async function setThoughtLevel(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletSessionSetThoughtLevelParamsSchema, rawParams);
  if (!params.thoughtLevel) {
    throw new ProtocolRequestError(-32602, "thoughtLevel is required");
  }
  const thoughtLevel = params.thoughtLevel;
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  await runSessionModelConfigMutation(record.app, async () => {
    await record.app.setThoughtLevel(thoughtLevel);
  });
  return await afterStateMutation(context, record, "thought_level_changed");
}

/**
 * Output styles (specs/personalization.md): the Host sends the resolved style of an open task; the
 * runtime's next turn uses it. A session that is not open here reports `applied: false` and picks
 * the style up from the runtime preferences when it starts.
 */
export async function setOutputStyle(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionSetOutputStyleParamsSchema, rawParams);
  const record = context.sessions.get(params.sessionId as SessionId);
  if (!record) return { applied: false };
  const style = params.outputStyle;
  record.app.runtime.updateConfig({
    outputStyle: style
      ? { name: style.name, prompt: style.prompt, ...(style.reminder ? { reminder: style.reminder } : {}) }
      : undefined,
  });
  if (style) record.outputStyle = style;
  else delete record.outputStyle;
  context.logger?.info("Orvlet Protocol output style changed", {
    event: "orvlet_protocol.output_style.changed",
    module: "bootstrap.orvlet_protocol",
    sessionId: params.sessionId,
    styleId: style?.id ?? "default",
  });
  return { applied: true };
}

/**
 * Phone control (row 1706): the owning Local Host sends a task's lock and grant when they change;
 * the open runtime applies them before its next turn. A task not open here reports `applied: false`
 * and reads them from the runtime preferences when it starts.
 */
export async function setPhoneControl(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionSetPhoneControlParamsSchema, rawParams);
  const record = context.sessions.get(params.sessionId as SessionId);
  if (!record) return { applied: false };
  const preference = params.phoneControl ?? undefined;
  record.app.runtime.updateConfig({ phoneControl: preference });
  // The lock only tightens: a locked record stays locked when a grant ends.
  if (preference || record.phoneControl) record.phoneControl = { localOnly: true, ...(preference?.grant ? { grant: preference.grant } : {}) };
  context.logger?.info("Orvlet Protocol phone control changed", {
    event: "orvlet_protocol.phone_control.changed",
    module: "bootstrap.orvlet_protocol",
    sessionId: params.sessionId,
    granted: Boolean(preference?.grant),
  });
  return { applied: true };
}

export async function setMode(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionSetModeParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId);
  assertExpectedRevision(record, params.expectedRevision);
  await record.app.setMode(params.mode);
  return await afterStateMutation(context, record, "mode_changed");
}

export async function closeSession(context: OrvletProtocolAgentServerContext, rawParams: unknown) {
  const params = parseParams(orvletSessionCloseParamsSchema, rawParams);
  if ("resetFault" in params) {
    await resetProtocolCloseFault(context, params.sessionId, params.workspace);
    return { closed: true };
  }
  const lifecycle = getSessionLifecycle(context);
  if (lifecycle.isFaulted(params.sessionId)) {
    throw new ProtocolRequestError(-32010, "Session runtime is faulted. Explicit close recovery is required.");
  }
  const record = requireSession(context, params.sessionId);
  return closeProtocolSession(context, params.sessionId, record, params.expectedPersistence);
}

export async function generateWorkspaceText(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
) {
  const params = parseParams(orvletWorkspaceGenerateTextParamsSchema, rawParams);
  const active = Array.from(context.sessions.values()).find(
    (record) => record.workspace.workspaceKey === params.workspace.workspaceKey,
  );
  const input = {
    selection: params.selection,
    ...(params.prompt ? { prompt: params.prompt } : {}),
    ...(params.messages ? { messages: params.messages } : {}),
    ...(params.tools
      ? {
          tools: params.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        }
      : {}),
    querySource: params.querySource,
    ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}),
  };
  const app =
    active?.app ??
    (await createWorkspaceOrvletApp(context, params.workspace, {
      env: context.deps.env,
      eventStore: context.deps.createSessionEventStore("workspace-generate-text"),
      runtimeConfig: {
        workingDirectory: params.workspace.workspacePath,
      },
      sessionStore: context.deps.sessionStore,
      version: context.deps.version,
    }));

  try {
    // Streamed text (specs/inline-prompt-editing.md): only with an operationId to address it.
    const operationId = params.operationId;
    const result = await app.generateWorkspaceText(input, {
      abortSignal,
      ...(params.streamDeltas && operationId
        ? {
            onTextDelta: (delta: string) =>
              context.notify({ method: orvletProtocolNotifications.workspaceGenerateTextDelta, params: { operationId, delta } }),
          }
        : {}),
    });
    return {
      text: result.text,
      selection: result.selection,
      finishReason: result.finishReason,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
    };
  } finally {
    if (!active) {
      await app.close?.();
    }
  }
}

function ensureNoActiveTurn(record: OrvletProtocolSessionRecord, message: string): void {
  if (!record.activeAbortController) {
    return;
  }
  throw new ProtocolRequestError(-32010, message);
}

function appendPlanModeGoalContinuationNote(response: string): string {
  return `${response}\n\n${PLAN_MODE_GOAL_CONTINUATION_SKIPPED_MESSAGE}`;
}

function formatGoalSummary(target: ProtocolGoalTarget | null): string {
  if (!target) {
    return "No goal is set. Use /goal <objective> to set one.";
  }

  return formatGoalChanged(`Goal ${target.status}`, target);
}

function formatGoalChanged(title: string, target: ProtocolGoalTarget): string {
  const lines = [title, `Objective: ${target.objective}`];
  if (target.tokensUsed !== undefined || target.tokenBudget !== undefined) {
    const budget =
      target.tokenBudget === null || target.tokenBudget === undefined
        ? "none"
        : target.tokenBudget.toString();
    lines.push(`Usage: ${target.tokensUsed ?? 0} tokens / ${budget}`);
  }
  if (target.timeUsedSeconds !== undefined) {
    lines.push(`Time: ${target.timeUsedSeconds} seconds`);
  }
  return lines.join("\n");
}

function assertExpectedProviderRevision(
  _context: OrvletProtocolAgentServerContext,
  _record: OrvletProtocolSessionRecord,
  expectedProviderRevision: string | undefined,
): void {
  // Compatible with old client fields. Provider revision has been processed Registry Manage yourself, no longer accept Host CAS.
  void expectedProviderRevision;
}

export async function ensureSessionModelAvailableForNextTurn(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
): Promise<void> {
  // The Host may have just saved the provider file (for example adding or switching an account,
  // specs/provider-account-switcher.md). The agent's registry otherwise sees that only at its next
  // poll, so a turn sent right away would be prepared with the previous credential binding and be
  // refused by the Host. Re-read the provider file before the turn's model is prepared; a failed
  // read keeps the current registry, and the Host's binding check still refuses stale settings.
  try {
    await context.deps.refreshProviderRegistry?.("next-turn");
  } catch (error) {
    context.logger?.warn("Provider settings could not be re-read before the turn", {
      event: "orvlet_protocol.next_turn.provider_refresh_failed",
      module: "bootstrap.orvlet_protocol",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (await ensureSessionModelAvailable(context, record)) {
    record.stateRevision++;
  }
}

async function resolveForkTarget(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  target: OrvletSessionHistoryTarget,
): Promise<{ targetCheckpointId?: string; targetMessageId?: string }> {
  if (target.kind === "latestCheckpoint") {
    return {};
  }
  if (target.kind === "checkpoint") {
    return { targetCheckpointId: target.checkpointId };
  }
  if (target.kind === "message") {
    return { targetMessageId: target.messageId };
  }
  return {
    targetMessageId: await resolveTurnMessageId(context, record, target.turnIndex, "assistant"),
  };
}

async function resolveTurnMessageId(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  turnIndex: number,
  role: "assistant" | "user",
): Promise<MessageId> {
  const messages = (await readActiveSessionMessages(context, record)).filter(
    isUserVisibleSessionMessage,
  );
  let currentTurn = -1;
  let lastAssistantForTargetTurn: MessageId | undefined;
  for (const message of messages) {
    if (message.info.role === "user") {
      if (role === "assistant" && currentTurn === turnIndex && lastAssistantForTargetTurn) {
        // fork/rewind targets the assistant turn of the target turn,
        // not the trailing user message if scanning reaches the end of history.
        // assistant, Only the last round can fork; compact summary and fork notice This type synthetic
        // user It will turn the last round into the non-final round. to return to the stabil goal directly before leaving the goal round.
        return lastAssistantForTargetTurn;
      }
      currentTurn += 1;
      if (role === "user" && currentTurn === turnIndex) {
        return message.info.id as MessageId;
      }
      continue;
    }
    if (message.info.role === "assistant" && currentTurn === turnIndex) {
      lastAssistantForTargetTurn = message.info.id as MessageId;
    }
  }
  if (role === "assistant" && lastAssistantForTargetTurn) {
    return lastAssistantForTargetTurn;
  }
  throw new ProtocolRequestError(
    orvletProtocolErrorCodes.sessionUnavailable,
    `Cannot resolve ${role} message for turnIndex=${turnIndex}`,
  );
}

export async function getTaskTokenUsage(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletTaskTokenUsageParamsSchema, rawParams ?? {});
  const usageStore = context.deps.sessionStore as Partial<UsageStorePort> | undefined;
  if (!usageStore?.queryTaskUsage) {
    return {
      sessionId: params.sessionId,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      modelRequestCount: 0,
      modelErrorCount: 0,
      inputBaselineBySource: {},
      models: [],
    };
  }

  const usage = await usageStore.queryTaskUsage({
    sessionID: params.sessionId as SessionId,
  });
  const ai = await readTaskAiUsage(context.deps.sessionStore, params.sessionId, usage);
  const messageCounts = params.sessionDetails
    ? await countTaskMessages(context, params.sessionId as SessionId)
    : undefined;
  const storagePath = params.sessionDetails ? storagePathOf(context.deps.sessionStore) : undefined;
  return {
    sessionId: params.sessionId,
    totalTokens: usage.totalTokens,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheReadTokens: usage.cacheReadTokens,
    modelRequestCount: usage.modelRequestCount,
    modelErrorCount: usage.modelErrorCount,
    inputBaselineBySource: usage.inputBaselineBySource,
    models: usage.models,
    ...(usage.agents ? { agents: usage.agents } : {}),
    ...(ai ? { ai } : {}),
    ...(usage.cacheMisses ? { cacheMisses: usage.cacheMisses } : {}),
    ...(usage.cacheMissesTruncated !== undefined ? { cacheMissesTruncated: usage.cacheMissesTruncated } : {}),
    ...(messageCounts ? { messageCounts } : {}),
    ...(storagePath ? { storagePath } : {}),
  };
}

/** The SQLite file of a store that exposes one (`/session`, specs/model-cost-and-budgets.md). */
function storagePathOf(store: unknown): string | undefined {
  const path = (store as { databasePath?: unknown } | undefined)?.databasePath;
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

/**
 * `/session` message counts (specs/model-cost-and-budgets.md): stored real-user prompts and visible
 * assistant replies. Runtime notices, timeline markers, compaction summaries and composer shell
 * rows are not messages. Undefined when the store cannot list messages.
 */
async function countTaskMessages(
  context: OrvletProtocolAgentServerContext,
  sessionId: SessionId,
): Promise<{ user: number; assistant: number } | undefined> {
  const store = context.deps.sessionStore;
  if (!store?.messages) return undefined;
  const [all, session] = await Promise.all([
    store.messages({ sessionID: sessionId }).catch(() => undefined),
    store.getSession(sessionId).catch(() => undefined),
  ]);
  if (!all) return undefined;
  // The active branch only (a rewound or forked-away branch is not part of the task any more).
  const messages = selectActiveConversationBranch(all, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
  let user = 0;
  let assistant = 0;
  for (const message of messages) {
    const semantics = message.info.semantics;
    if (semantics?.transcriptVisibility === "hidden") continue;
    // Private `!!` prompts and shell rows are not conversation messages.
    if (isPrivateComposerMessage(message.info)) continue;
    if (message.info.role === "user") {
      if (semantics ? semantics.kind === "user_prompt" && semantics.origin === "real_user" : true) {
        user += 1;
      }
      continue;
    }
    if (semantics && (semantics.kind !== "assistant_response" || semantics.source === "composer_shell")) {
      continue;
    }
    assistant += 1;
  }
  return { user, assistant };
}

/**
 * Purely Configurate Event Collection: Only Change the Session Selection (Model)/Cooperation pattern) does not represent the user message activity.
 * These events are not bump record.updatedAt (= sessions-index lastActivityAt),
 * Avoid configuration of the operations drive side bar list rearranged according to the activity time.
 * - ModelSelected / SessionModeChanged: Purely configuration changes (cutting model)/and the model).
 * - SessionTitleUpdated: The title is the session metadata; Cold recovery will be for v4 The title of the event,
 *   Therefore, it is not possible to consider historical tasks as just active and top to the top of the list.
 * - SessionResumed: opened/Recovery session is reading, not activity.Cold recovery path is just put on
 *   record.updatedAt Filled back store The real time (see) resumeSession op and the explanation,
 *   If it is again resume The incident is Date.now(), opened/Updated tasks will be toped to the top of the list and re-listed.
 * - WorkspaceHookAdmissionUpdated: Cold Reassemble Workspace hook Access status, not representing user activity;
 *   If not blacklisted, status events sent after SessionResumed would erroneously flag historical tasks as active.
 * - HookRun*: hook lifecycle is turn/session Internal implementation details; normal turn News, tools and so on
 *   The event is responsible for updating time, cold recovery SessionStart hook It is not possible to create one user activity alone.
 */
function isNonActivitySessionEvent(event: SessionEvent): boolean {
  return (
    event.type === SessionEventType.ModelSelected ||
    event.type === SessionEventType.SessionModeChanged ||
    event.type === SessionEventType.SessionTitleUpdated ||
    event.type === SessionEventType.SessionResumed ||
    event.type === SessionEventType.WorkspaceHookAdmissionUpdated ||
    event.type === SessionEventType.TurnInterruptionChanged ||
    event.type === SessionEventType.TranscriptSaveChanged ||
    event.type === SessionEventType.AdvisorModelChanged ||
    event.type === SessionEventType.TaskRoutingChanged ||
    event.type === SessionEventType.TaskMemoryChanged ||
    event.type === SessionEventType.AgentProfileDefaultsChanged ||
    event.type === SessionEventType.TurnBriefChanged ||
    event.type === SessionEventType.HookRunStarted ||
    event.type === SessionEventType.HookRunProgress ||
    event.type === SessionEventType.HookRunCompleted ||
    event.type === SessionEventType.HookRunFailed ||
    event.type === SessionEventType.HookRunBlocked
  );
}

/**
 * `record.persistence` is runtime"Meeting has been sustained” facts of the protocol side mirror: deferred = draft (Not to enter session/list,
 * Not to enter sessions-index, can be expectedPersistence="deferred" The conditions are closed and the return is on the first route accepted The moment
 * Starting the competition requires atomic judgment, see startPromptTurn / admission), but**any of**by runtime First Persistence
 * The route must leave the meeting draft — the central launch session by runtime fall and go controlOnly
 * Starting the wheel, without a start record Always was deferred, sessions-index See it as draft And hoping over, the side bar never appears.
 * The only entrance to the event runtime Facts of the Sustainability: After Sustainable runtime At least one incident
 * (SessionTitleUpdated first_input), immediately after that ingest I’ll push the session forward sessions-index.
 * The test stone runtime This is not possible (`as never`), Absence is not correct.
 */
function reconcileRecordPersistence(record: OrvletProtocolSessionRecord): void {
  if (record.persistence !== "deferred") return;
  if (record.app.runtime?.isSessionPersisted?.() === true) record.persistence = "immediate";
}

export function onSessionEvent(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
): void {
  if (String(event.sessionId) !== record.app.sessionId) {
    // subagent runtime Repeated Father runtime The external event sink, but raw child event
    // It still belongs child session. Unconditional use parent record id ingest will give child topic After opening
    // No more update, and there may be errors bump Father’s task time. here must first according to the event itself sessionId
    // Routing and returning; parent mirror event Use itself parent sessionId, Continue to go down there are both links.
    context.v4Gateway?.ingestDetachedLiveSession(
      String(event.sessionId),
      event,
      record.app.sessionId,
    );
    return;
  }
  // record.updatedAt is sessions-index of lastActivityAt The source of fact ( v4-bridge
  // getSessionIndexMeta), UI The side bar is ordered according to it. pure configuration/Recovery/The title metadata event is not a user session activity
  // No difference before bump will give"Cut a model/Open the task"moves the task to the front of the list and triggers a complete reorder.
  const nonActivityEvent = isNonActivitySessionEvent(event);
  if (event.type === SessionEventType.ModelSelected) {
    // Return of candidates only the initial service UI; The user’s new choice may not be revived by the old candidate after its entry into force.
    delete record.restoredModelSelection;
  }
  if (!nonActivityEvent) {
    record.updatedAt = Date.now();
  }
  if (event.type === SessionEventType.SessionTitleUpdated) {
    const payload = event.payload as { source?: string; sessionCreatedAt?: unknown };
    const created = payload.sessionCreatedAt;
    if (payload.source === "first_input" && typeof created === "number" && Number.isSafeInteger(created) && created > 0) record.createdAt = created;
  }
  reconcileRecordPersistence(record);
  // Download sideway does not depend on chat subscription; put on deliveryKind Before judgment, avoid the old subscription withdrawal after diagnosis again interrupted.
  observeSessionDebug(record, event);
  // v4 authority: unconditional events v4 projected/the publisher — v4 subscribe does not depend on the old agreement
  // deliveryKind Rhythm, the pace of gateway by subscribers profile self-modification of the
  context.v4Gateway?.ingest(record.app.sessionId, event);
  // Sleep watch progress and lost-connection detection (specs/interrupted-turns.md).
  observeTurnInterruptionEvent(context, record, event);
  if (!record.deliveryKind) return;
  const deltaInfo = readStreamingDeltaBatchableEvent(event);
  if (deltaInfo && !shouldHideProtocolSessionEvent(record, event)) {
    const batchState = getLiveProtocolStreamingDeltaBatchState(record, record.deliveryKind);
    if (batchState.batch && batchState.batch.batchKey !== deltaInfo.batchKey) {
      flushLiveProtocolStreamingDeltaBatch(context, record, record.deliveryKind);
    }
    batchState.batch = mergeProtocolStreamingDeltaBatch(batchState.batch, event, deltaInfo);
    if (
      deltaInfo.shouldFlushFirstDelta &&
      !batchState.flushedFirstDeltaBatchKeys.has(deltaInfo.batchKey)
    ) {
      flushLiveProtocolStreamingDeltaBatch(context, record, record.deliveryKind);
      batchState.flushedFirstDeltaBatchKeys.add(deltaInfo.batchKey);
      return;
    }
    if (
      batchState.batch.delta.length >= batchState.batch.maxChars ||
      shouldFlushProtocolStreamingDeltaBatchForInterval(
        batchState.batch,
        batchState.lastFlushAtByBatchKey,
      )
    ) {
      flushLiveProtocolStreamingDeltaBatch(context, record, record.deliveryKind);
    }
    return;
  }

  resetLiveProtocolStreamingDeltaBatch(context, record, record.deliveryKind);
  sendProtocolSessionEvent(context, record, event, record.deliveryKind);
}

function flushLiveProtocolStreamingDeltaBatch(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
): void {
  const batchState = getLiveProtocolStreamingDeltaBatchState(record, deliveryKind);
  if (!batchState.batch) {
    return;
  }
  rememberProtocolStreamingDeltaBatchFlush(batchState.lastFlushAtByBatchKey, batchState.batch);
  const event = materializeProtocolStreamingDeltaBatch(batchState.batch);
  batchState.batch = undefined;
  // The performance repair: provider sets Write/Edit input and reasoning/text Cut output to a large amount of small delta.
  // in protocol The boundary is close to the stability byte budget diff, renderer still under delta Added, but no longer awakened by each pack.
  // Text sensation SessionEvent.timestamp Low frequency flush, cannot be used live setTimeout, otherwise replay The boundary cannot be regained.
  sendProtocolSessionEvent(context, record, event, deliveryKind);
}

function resetLiveProtocolStreamingDeltaBatch(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  deliveryKind?: OrvletDeliveryKind,
): void {
  const batchState = getLiveProtocolStreamingDeltaBatchState(record, deliveryKind);
  flushLiveProtocolStreamingDeltaBatch(context, record, deliveryKind);
  batchState.flushedFirstDeltaBatchKeys.clear();
  batchState.lastFlushAtByBatchKey.clear();
}

function sendProtocolSessionEvent(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  event: SessionEvent,
  deliveryKind?: OrvletDeliveryKind,
): void {
  const mappedEvent = mapProtocolSessionEvent(context, record, event, deliveryKind);
  if (!mappedEvent) return;
  context.notify({
    method: "session/event",
    params: mappedEvent,
  });
  logProtocolSessionEventSent(context, event, mappedEvent);
}

function resolveProtocolBashShellSelection(
  context: OrvletProtocolAgentServerContext,
): ExecutionShellSelection {
  return resolveEffectiveBashShellSelection({
    env: context.deps.env ?? process.env,
    platform: context.deps.platform ?? process.platform,
  }).selection;
}

async function requestSessionRuntimePreferences(
  context: OrvletProtocolAgentServerContext,
  sessionId: SessionId,
  scope: OrvletSessionRuntimePreferencesScope,
  workspace: Pick<OrvletWorkspaceRef, "workspaceIdentity" | "workspacePath">,
  trace?: OrvletProtocolTrace,
): Promise<OrvletSessionRuntimePreferencesResult> {
  const startedAt = Date.now();
  // OrvletProtocolTrace.traceId The level of the agreement string; LogContext Needed branded TraceId,
  // According to this document, there are both practical statements of receipt, to avoid multiple logs building repeated conversions.
  const traceId = trace?.traceId as TraceId | undefined;
  context.logger?.debug("Orvlet Protocol runtime preferences request started", {
    event: "orvlet_protocol.runtime_preferences.request_started",
    module: "bootstrap.orvlet_protocol",
    scope,
    sessionId,
    traceId,
  });
  try {
    const result = await context.requestClient(
      orvletProtocolMethods.sessionRequestRuntimePreferences,
      {
        sessionId,
        scope,
        ...(workspace.workspacePath.trim() ? { workspacePath: workspace.workspacePath } : {}),
        ...(workspace.workspaceIdentity?.trim()
          ? { workspaceIdentity: workspace.workspaceIdentity.trim() }
          : {}),
      },
      orvletSessionRuntimePreferencesResultSchema,
      {
        timeoutMs: ORVLET_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
        ...(trace ? { trace } : {}),
      },
    );
    context.logger?.debug("Orvlet Protocol runtime preferences response received", {
      durationMs: Math.max(0, Date.now() - startedAt),
      event: "orvlet_protocol.runtime_preferences.response_received",
      module: "bootstrap.orvlet_protocol",
      scope,
      sessionId,
      traceId,
    });
    return result;
  } catch (error) {
    const errorCode = error instanceof ProtocolRequestError ? error.code : undefined;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const diagnostic = {
      durationMs: Math.max(0, Date.now() - startedAt),
      errorCode,
      errorMessage,
      event: "orvlet_protocol.runtime_preferences.request_failed",
      module: "bootstrap.orvlet_protocol",
      scope,
      sessionId,
      traceId,
    };
    if (errorCode === -32022) {
      // Diagnosis: Preferred request overtime occurs in runtime Before registration; recording session/scope, Difference
      // Distinguishes "host did not receive or acknowledge" from failures in other stages of the recovery process.
      context.logger?.warn("Orvlet Protocol runtime preferences request timed out", diagnostic);
    } else if (errorCode !== -32601 && errorCode !== -32020) {
      context.logger?.warn("Orvlet Protocol runtime preferences request failed", diagnostic);
    } else {
      context.logger?.debug(
        "Orvlet Protocol runtime preferences compatibility fallback",
        diagnostic,
      );
    }
    if (error instanceof ProtocolRequestError && (error.code === -32601 || error.code === -32020)) {
      // Compatible with old Host or no Host of pure CLI Creating a path; Memory The product is closed,
      // Improved search retains the original default open, other protocols/Transmission errors still stop runtime to create.
      return {
        askUserQuestionAutoResolutionEnabled: true,
        memoryEnabled: false,
        modelContextBudgetStrategy: DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
        nativeSearchEnhancementsEnabled: true,
      };
    }
    throw error;
  }
}

async function resolveSessionStartupPreferences(
  context: OrvletProtocolAgentServerContext,
  sessionId: SessionId,
  source: SessionStartupPreferencesSource,
  workspace: Pick<OrvletWorkspaceRef, "workspaceIdentity" | "workspacePath">,
  trace?: OrvletProtocolTrace,
): Promise<SessionStartupPreferences> {
  if (source.kind === "inherit") {
    const inheritedShellSelection = source.parent.app.runtime.getSessionShellSelection();
    return {
      memoryEnabled: source.parent.memoryEnabled,
      ...(source.parent.memoryAutoRecallEnabled ? { memoryAutoRecallEnabled: true } : {}),
      ...(source.parent.historyPersistence
        ? { historyPersistence: source.parent.historyPersistence }
        : {}),
      ...(source.parent.secureWipeOnDelete ? { secureWipeOnDelete: true } : {}),
      ...(source.parent.computerUse ? { computerUse: source.parent.computerUse } : {}),
      ...(source.parent.webSearch ? { webSearch: source.parent.webSearch } : {}),
      ...(source.parent.imageGeneration ? { imageGeneration: source.parent.imageGeneration } : {}),
      ...(source.parent.mediaGeneration ? { mediaGeneration: source.parent.mediaGeneration } : {}),
      ...(source.parent.accountConnectors ? { accountConnectors: source.parent.accountConnectors } : {}),
      ...(source.parent.promptInjection ? { promptInjection: source.parent.promptInjection } : {}),
      // A child of a phone-local conversation is local-only too; only the main task drives the phone.
      ...(source.parent.phoneControl ? { phoneControl: { localOnly: true as const } } : {}),
      ...(source.parent.gitAgentPolicy ? { gitAgentPolicy: source.parent.gitAgentPolicy } : {}),
      ...(source.parent.appleData ? { appleData: source.parent.appleData } : {}),
      ...(source.parent.workspaceInstructions
        ? { workspaceInstructions: source.parent.workspaceInstructions }
        : {}),
      ...(source.parent.tasteInstructionSnapshot ? { tasteInstructionSnapshot: source.parent.tasteInstructionSnapshot } : {}),
      ...(source.parent.outputStyle ? { outputStyle: source.parent.outputStyle } : {}),
      ...(source.parent.inheritedContext ? { inheritedContext: source.parent.inheritedContext } : {}),
      ...(source.parent.inheritedMcpServers?.length
        ? { inheritedMcpServers: source.parent.inheritedMcpServers }
        : {}),
      modelContextBudgetStrategy: DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
      nativeSearchEnhancementsEnabled: source.parent.nativeSearchEnhancementsEnabled,
      autoCompactThresholdPercent: source.parent.autoCompactThresholdPercent,
      autoCompactStrategy: source.parent.autoCompactStrategy,
      ...(source.parent.systemPromptProfile ? { systemPromptProfile: source.parent.systemPromptProfile } : {}),
      attachmentTokenBudget: source.parent.attachmentTokenBudget,
      contextHandoffMaxChars: source.parent.contextHandoffMaxChars,
      resolveInitialBashShellSelection: async () => inheritedShellSelection,
    };
  }

  const runtimePreferences = await requestSessionRuntimePreferences(
    context,
    sessionId,
    "runtime-materialization",
    workspace,
    trace,
  );
  // must be in session runtime Applications can be sent before the first question; the closed route will be waiting for already snooze Persistence complete.
  await context.v4Interactions.initializeAskUserQuestionAutoResolutionEnabled(
    runtimePreferences.askUserQuestionAutoResolutionEnabled,
  );
  return {
    memoryEnabled: runtimePreferences.memoryEnabled,
    ...(runtimePreferences.memoryAutoRecallEnabled === true ? { memoryAutoRecallEnabled: true } : {}),
    ...(runtimePreferences.historyPersistence
      ? { historyPersistence: runtimePreferences.historyPersistence }
      : {}),
    ...(runtimePreferences.secureWipeOnDelete === true ? { secureWipeOnDelete: true } : {}),
    ...(runtimePreferences.computerUse ? { computerUse: runtimePreferences.computerUse } : {}),
    ...(runtimePreferences.webSearch ? { webSearch: runtimePreferences.webSearch } : {}),
    ...(runtimePreferences.imageGeneration ? { imageGeneration: runtimePreferences.imageGeneration } : {}),
    ...(runtimePreferences.mediaGeneration ? { mediaGeneration: runtimePreferences.mediaGeneration } : {}),
    ...(runtimePreferences.accountConnectors?.length ? { accountConnectors: runtimePreferences.accountConnectors } : {}),
    ...(runtimePreferences.promptInjection
      ? { promptInjection: runtimePreferences.promptInjection }
      : {}),
    ...(runtimePreferences.phoneControl ? { phoneControl: runtimePreferences.phoneControl } : {}),
    ...(runtimePreferences.gitAgentPolicy ? { gitAgentPolicy: runtimePreferences.gitAgentPolicy } : {}),
    ...(runtimePreferences.appleData ? { appleData: runtimePreferences.appleData } : {}),
    ...(runtimePreferences.workspaceInstructions
      ? { workspaceInstructions: runtimePreferences.workspaceInstructions }
      : {}),
    ...(runtimePreferences.tasteInstructionSnapshot ? { tasteInstructionSnapshot: runtimePreferences.tasteInstructionSnapshot } : {}),
    ...(runtimePreferences.outputStyle ? { outputStyle: runtimePreferences.outputStyle } : {}),
    ...(runtimePreferences.inheritedContext
      ? { inheritedContext: runtimePreferences.inheritedContext }
      : {}),
    ...(runtimePreferences.inheritedMcpServers?.length
      ? { inheritedMcpServers: runtimePreferences.inheritedMcpServers }
      : {}),
    modelContextBudgetStrategy: DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
    nativeSearchEnhancementsEnabled: runtimePreferences.nativeSearchEnhancementsEnabled,
    autoCompactThresholdPercent:
      context.appRuntimePreferences.autoCompactThresholdPercent ?? runtimePreferences.autoCompactThresholdPercent,
    autoCompactStrategy:
      context.appRuntimePreferences.autoCompactStrategy ?? runtimePreferences.autoCompactStrategy,
    ...((context.appRuntimePreferences.systemPromptProfile ?? runtimePreferences.systemPromptProfile)
      ? {
          systemPromptProfile:
            context.appRuntimePreferences.systemPromptProfile ?? runtimePreferences.systemPromptProfile,
        }
      : {}),
    contextHandoffMaxChars:
      context.appRuntimePreferences.contextHandoffMaxChars ?? runtimePreferences.contextHandoffMaxChars,
    attachmentTokenBudget:
      "attachmentTokenBudget" in context.appRuntimePreferences
        ? context.appRuntimePreferences.attachmentTokenBudget
        : runtimePreferences.attachmentTokenBudget,
    resolveInitialBashShellSelection: async () => resolveProtocolBashShellSelection(context),
  };
}

async function materializeSessionRecord(
  context: OrvletProtocolAgentServerContext,
  params: OrvletSessionRecordParams,
  sessionId: SessionId,
  resume: boolean,
  source: SessionStartupPreferencesSource,
  trace?: OrvletProtocolTrace,
): Promise<OrvletProtocolSessionRecord> {
  const startupPreferences = await resolveSessionStartupPreferences(
    context,
    sessionId,
    source,
    resolveRecordWorkspace(context, params),
    trace,
  );
  return createRecord(context, params, sessionId, resume, startupPreferences, trace);
}

function resolveRecordWorkspace(
  context: OrvletProtocolAgentServerContext,
  params: OrvletSessionRecordParams,
): OrvletWorkspaceRef {
  return "workspace" in params && params.workspace
    ? params.workspace
    : buildWorkspaceRef({ workspacePath: context.deps.cwd ?? process.cwd() });
}

async function createRecord(
  context: OrvletProtocolAgentServerContext,
  params: OrvletSessionRecordParams,
  sessionId: SessionId,
  resume: boolean,
  startupPreferences: SessionStartupPreferences,
  trace?: OrvletProtocolTrace,
): Promise<OrvletProtocolSessionRecord> {
  const workspace = resolveRecordWorkspace(context, params);
  // Folder trust may have changed since the last session (specs/tool-approvals.md, "Folder trust").
  await refreshFolderTrustHookPolicy(context.deps.workspaceHookPolicyProvider);
  // Temporary chat (specs/temporary-chat.md): the marker is written before anything can reach the store,
  // and a resumed runtime of a remembered temporary chat stays temporary.
  const temporaryStorageRoot = resolveTemporarySessionStorageRoot(context.deps.env);
  const requestedTemporary = "temporary" in params && params.temporary === true;
  if (requestedTemporary) await rememberTemporarySession(temporaryStorageRoot, sessionId);
  const temporary =
    requestedTemporary || (await isRememberedTemporarySession(temporaryStorageRoot, sessionId));
  // Main-agent profile (specs/agent-profiles.md): resolved once on create and kept as a snapshot; a
  // resumed session applies its snapshot. An unknown id or an unreadable snapshot throws (fail closed).
  const mainAgentProfile = await establishSessionAgentProfile({
    cliStorageRoot: temporaryStorageRoot,
    storageRoot: resolveAgentProfileStorageRoot(context.deps.env),
    dotSettingsPath: resolveDotSettingsPath(context.deps.env),
    sessionId,
    requestedId: "agentProfile" in params ? params.agentProfile : undefined,
    resume,
    workingDirectory: workspace.workspacePath,
    ...(workspace.workspaceIdentity
      ? { workspaceIdentity: String(workspace.workspaceIdentity) }
      : {}),
    ...(context.logger ? { logger: context.logger } : {}),
  });
  // Recipe limits (specs/recipes.md): kept on create, applied on every later start (fail closed).
  const recipeLimits = await establishSessionRecipeLimits({
    cliStorageRoot: temporaryStorageRoot,
    sessionId,
    requested: "recipeLimits" in params ? params.recipeLimits : undefined,
    resume,
  });
  // Permission profile (specs/permission-profiles.md): resolved and checked once on create and kept
  // as a snapshot; a resumed session applies its snapshot. An unknown id, an unconfirmed widening or
  // an unreadable snapshot throws (fail closed).
  const permissionProfile = await establishSessionPermissionProfile({
    cliStorageRoot: temporaryStorageRoot,
    sessionId,
    request: "permissionProfile" in params ? params.permissionProfile : undefined,
    resume,
    scope: {
      workspaceRoot: workspace.workspacePath,
      ...(workspace.workspaceIdentity ? { workspaceIdentity: String(workspace.workspaceIdentity) } : {}),
    },
    ...(context.deps.env ? { env: context.deps.env } : {}),
  });
  if (resume) await assertTaskCreationProfiles(context.deps.sessionStore, sessionId, {
    agentProfile: mainAgentProfile,
    permissionProfile,
  });
  const rawEventStore = context.deps.createSessionEventStore(sessionId);
  // Learned shortcut recording (specs/learned-shortcut-replay.md, row 1981): the runtime's event
  // store is the only complete source of a turn's input and scheduled steps, so a decorator reports
  // a successful turn to the owning Host. Persistence is unchanged; a failed report records nothing.
  const learnedShortcutRecorder = learnedShortcutEventRecorder({
    record: (input) =>
      context.requestClient(
        orvletProtocolMethods.interactionRecordLearnedShortcut,
        { sessionId, request: input.request, steps: input.steps },
        orvletRecordLearnedShortcutResultSchema,
      ),
  });
  const eventStore = withLearnedShortcutRecording(rawEventStore, learnedShortcutRecorder);
  const traceContext = createProtocolRootTraceContext(sessionId, trace);
  const initialModel = "model" in params ? params.model : undefined;
  const parentSessionId =
    "parentSessionId" in params && params.parentSessionId
      ? (params.parentSessionId as SessionId)
      : undefined;
  const taskType = params.taskType ?? "interactive";
  const runtimeMcp = protocolMcpServersToRuntimeMcpConfig(params.mcpServers);
  // Explicit params win; otherwise the Host's runtime-preferences answer, so a runtime rebuilt without
  // create/resume params (a released v4 conversation) keeps its inherited servers.
  const inheritedMcpServerList = applyRecipeServers(
    ("inheritedMcpServers" in params ? params.inheritedMcpServers : undefined) ??
      startupPreferences.inheritedMcpServers,
    recipeLimits,
  );
  const inheritedMcp = protocolMcpServersToRuntimeMcpConfig(inheritedMcpServerList);
  context.logger?.info("Orvlet Protocol createRecord MCP config", {
    event: "orvlet_protocol.create_record.mcp_config",
    rootTraceId: traceContext.traceId,
    inboundTraceId: trace?.traceId,
    paramMcpServerCount: params.mcpServers?.length ?? 0,
    runtimeHasMcpConfig: Boolean(runtimeMcp),
    runtimeMcpServerCount: Object.keys(runtimeMcp?.servers ?? {}).length,
    inheritedMcpServerCount: Object.keys(inheritedMcp?.servers ?? {}).length,
    sessionId,
    workspaceKey: workspace.workspaceKey,
    workspacePath: workspace.workspacePath,
  });
  // automation-port Requires reading of this session in real time model/mode/thought; record in app It was built afterwards.
  // Inverting with the variable holders: CronCreate in turn calling in create() when record It is already ready.
  let ownSessionRecord: OrvletProtocolSessionRecord | undefined;
  const app = await createWorkspaceOrvletApp(context, workspace, {
    env: context.deps.env,
    eventStore,
    resume,
    // External ACP agent (specs/external-agents.md); a resumed task restores it from its session entry.
    ...("externalAgent" in params && params.externalAgent ? { externalAgent: params.externalAgent } : {}),
    runtimeConfig: {
      mode: "mode" in params ? params.mode : undefined,
      modelSelection: "model" in params ? toRuntimeModelSelection(initialModel) : undefined,
      parentSessionId,
      taskType,
      // Dynamic workflow gate: this create/resume parameter takes priority; when absent the host
      // synchronized workspace-level conclusion is read, and both are false (fail-closed).
      // The conclusion is that both are not false (fail-closed). here**You must write a clear bull**, cannot be saved
      // undefined: core The absence is defined as “not engaging in the ash, retaining all the tools” TUI / headless /
      // workflow_child The word is trusted Host The creation session cannot fall into that exemption.
      dynamicWorkflowEnabled:
        ("dynamicWorkflowEnabled" in params && params.dynamicWorkflowEnabled === true) ||
        context.appRuntimePreferences.dynamicWorkflowEnabled === true,
      // The tool on the protocol side allows/The rejection list is session The security level must be reached runtimeConfig,
      // You can not depend only prompt Text restrictions, otherwise built-in tools and dynamics MCP The tool may still go beyond the calling side.
      toolAllowlist: applyRecipeToolLimit("toolAllowlist" in params ? params.toolAllowlist : undefined, recipeLimits),
      toolDisallowlist: "toolDenylist" in params ? params.toolDenylist : undefined,
      nativeSearchEnhancementsEnabled: startupPreferences.nativeSearchEnhancementsEnabled,
      modelContextBudgetStrategy: startupPreferences.modelContextBudgetStrategy,
      ...(startupPreferences.systemPromptProfile
        ? { systemPromptProfile: startupPreferences.systemPromptProfile }
        : {}),
      compact: {
        thresholdPercentOverride: startupPreferences.autoCompactThresholdPercent,
        ...(startupPreferences.autoCompactStrategy ? { strategy: startupPreferences.autoCompactStrategy } : {}),
        ...(startupPreferences.attachmentTokenBudget
          ? { attachmentTokenBudget: startupPreferences.attachmentTokenBudget }
          : {}),
        ...(startupPreferences.contextHandoffMaxChars ? { handoffMaxChars: startupPreferences.contextHandoffMaxChars } : {}),
      },
      // Memory Settings is existing CLI features.memory/use External total switch. only when closed
      // Writing override, Avoid reverse opening values covering users already CLI Prohibited configuration.
      // Automatic recall (specs/memory-auto-recall.md) only rides on memory that is on.
      ...(startupPreferences.memoryEnabled
        ? startupPreferences.memoryAutoRecallEnabled
          ? { memory: { autoRecall: true } }
          : {}
        : { memory: { enabled: false } }),
      // Settings → Data & storage → Save prompt history (specs/history-persistence.md).
      ...(startupPreferences.historyPersistence
        ? { historyPersistence: startupPreferences.historyPersistence }
        : {}),
      ...(startupPreferences.secureWipeOnDelete === true ? { secureWipeOnDelete: true } : {}),
      // A temporary chat extracts no memories and records no usage.
      ...(temporary ? { memory: { enabled: false }, ephemeral: true } : {}),
      // Started from a paired phone: Computer Use app approvals expire after 30 minutes (row 1936).
      ...("startedFromDispatch" in params && params.startedFromDispatch === true ? { startedFromDispatch: true } : {}),
      // Computer Use tools are registered only when the Host reports the feature as enabled.
      ...(startupPreferences.computerUse?.enabled
        ? {
            computerUse: {
              enabled: true,
              allowedApps: startupPreferences.computerUse.allowedApps,
              readOnlyApps: startupPreferences.computerUse.readOnlyApps,
              deniedApps: startupPreferences.computerUse.deniedApps,
            },
          }
        : {}),
      // Web search backend choice (specs/web-search.md); the key is asked for per search.
      ...(startupPreferences.webSearch ? { webSearch: startupPreferences.webSearch } : {}),
      // GenerateImage is offered only when the Host reports an engine and a chosen image model.
      ...(startupPreferences.imageGeneration?.enabled ? { imageGeneration: startupPreferences.imageGeneration } : {}),
      // GenerateMedia is offered only when the Host reports media jobs with engine routes.
      ...(startupPreferences.mediaGeneration?.enabled ? { mediaGeneration: startupPreferences.mediaGeneration } : {}),
      // Connected accounts of this project; the tools register only when the list is not empty.
      ...(startupPreferences.accountConnectors?.length ? { accountConnectors: startupPreferences.accountConnectors } : {}),
      ...(startupPreferences.promptInjection
        ? { promptInjection: startupPreferences.promptInjection }
        : {}),
      // Phone-local conversation (row 1706): local models only, no web/plugin/cross-chat tools.
      ...(startupPreferences.phoneControl ? { phoneControl: startupPreferences.phoneControl } : {}),
      ...(startupPreferences.gitAgentPolicy ? { gitAgentPolicy: startupPreferences.gitAgentPolicy } : {}),
      ...(startupPreferences.workspaceInstructions
        ? { workspaceInstructions: startupPreferences.workspaceInstructions }
        : {}),
      ...(startupPreferences.tasteInstructionSnapshot ? { tasteInstructionSnapshot: startupPreferences.tasteInstructionSnapshot } : {}),
      // Output style (specs/personalization.md): an "Output Style" system section and a reminder.
      ...(startupPreferences.outputStyle
        ? {
            outputStyle: {
              name: startupPreferences.outputStyle.name,
              prompt: startupPreferences.outputStyle.prompt,
              ...(startupPreferences.outputStyle.reminder
                ? { reminder: startupPreferences.outputStyle.reminder }
                : {}),
            },
          }
        : {}),
      ...(startupPreferences.inheritedContext
        ? { inheritedContext: startupPreferences.inheritedContext }
        : {}),
      ...(permissionProfile ? sessionPermissionProfileRuntimeConfig(permissionProfile) : {}),
      // desktop-continuous session/create by UI first analyzed ~/.orvlet/.agents of enabled MCP,
      // but protocol app-server Not to read myself UI/main on the side MCP store; beforehand createRecord Not to
      // params.mcpServers Injection runtimeConfig, Caused in the journal runtimeHasMcpConfig=false, The tool never starts.
      // MCP is runtime The start time is set, so it must be session create/Restore the boundary once written runtimeConfig.mcp.
      ...(runtimeMcp ? { mcp: runtimeMcp } : {}),
      ...(inheritedMcp ? { inheritedMcpServers: inheritedMcp.servers } : {}),
      // Before only TUI The Road ( tui-prompt-handler)Injection titleGeneration,
      // Orvlet Protocol app-server created by session (desktop/web/mobile)No news, resulting
      // shouldAttemptSessionTitleGeneration of `if (!config.titleGeneration) return false`
      // For ever, the model is created title The request is never triggered, the side bar title is still stopping first_input The User query.
      // Here is a default configuration opened; whether specifically generated is still runtime by parent/taskType/turnNumber to close.
      // automation Execution session clearly shut down the second name, avoiding answering content covering the original user query The title.
      titleGeneration: params.titleGenerationEnabled === false ? { enabled: false } : {},
      workingDirectory: workspace.workspacePath,
      // Identity isolation and route execution separate: core Only take identity Writing session.workspace_id,
      // workingDirectory The real path on the remote machine; local workspace preserve undefined.
      workspaceIdentity: workspace.workspaceIdentity as WorkspaceId | undefined,
    },
    // Orvlet Protocol app-server There was no previously expected interaction broker,
    // core Meeting permission / AskUserQuestion Only to refuse, UI No blocking request will never be received.
    // This is the blocking of interaction server-to-client JSON-RPC request, by app through response Released runtime.
    permissionBroker: createProtocolInteractionBroker(context),
    ...(mainAgentProfile ? { mainAgentProfile } : {}),
    automationPort: createProtocolAutomationPort(context, () => ownSessionRecord),
    resolveInitialBashShellSelection: startupPreferences.resolveInitialBashShellSelection,
    // browser-use: agent.browsers.* Translate the order into interaction/browserExecute the reverse request.
    browserControlPort: createProtocolBrowserControlBroker(context),
    // Computer Use: tool commands become interaction/computerUseExecute requests to the Host.
    computerUsePort: createProtocolComputerUseBroker(context),
    // PhoneControl (row 1706): interaction/phoneControlExecute requests to the owning Local Host.
    phoneControlPort: createProtocolPhoneControlBroker(context),
    // Apple data connectors: one Host-provided stdio MCP server for the enabled connectors.
    ...(startupPreferences.appleData
      ? {
          hostBuiltInMcpServers: {
            [APPLE_DATA_MCP_SERVER_NAME]: buildAppleDataMcpServerConfig(startupPreferences.appleData),
          },
        }
      : {}),
    // Protocol server is trusted Desktop/Web/Mobile Host; The gray switch is injected from here clearly,
    // Not from workspace/project Configuration or environmental variables are read and can still be rolled back to when closed by deleting the field hard block.
    workspaceHookTrustEnabled: true,
    // none session of Settings Trust had surrounded managed policy; session Runtime and
    // workspace RPC must be shared Host The same possessed provider, They cannot create each one policy.
    workspaceHookPolicyProvider: context.deps.workspaceHookPolicyProvider,
    workspaceHookReviewHost: {
      taskId: sessionId,
      runId: `workspace-hook-run:${sessionId}:${crypto.randomUUID()}`,
      workspaceLabel:
        workspace.workspacePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? workspace.workspacePath,
      ...(workspace.remoteSessionId ? { remoteSessionId: workspace.remoteSessionId } : {}),
    },
    sessionId,
    sessionStore: context.deps.sessionStore,
    traceContext,
    version: context.deps.version,
    modelIoFullRetentionEnabled: context.appRuntimePreferences.modelIoFullRetentionEnabled,
  });
  const now = Date.now();
  const record: OrvletProtocolSessionRecord = {
    app,
    createdAt: now,
    eventStore,
    memoryEnabled: startupPreferences.memoryEnabled,
    ...(startupPreferences.memoryAutoRecallEnabled ? { memoryAutoRecallEnabled: true } : {}),
    ...(startupPreferences.historyPersistence
      ? { historyPersistence: startupPreferences.historyPersistence }
      : {}),
    ...(startupPreferences.secureWipeOnDelete === true ? { secureWipeOnDelete: true } : {}),
    ...(startupPreferences.computerUse ? { computerUse: startupPreferences.computerUse } : {}),
    ...(startupPreferences.webSearch ? { webSearch: startupPreferences.webSearch } : {}),
    ...(startupPreferences.imageGeneration ? { imageGeneration: startupPreferences.imageGeneration } : {}),
    ...(startupPreferences.mediaGeneration ? { mediaGeneration: startupPreferences.mediaGeneration } : {}),
    ...(startupPreferences.accountConnectors ? { accountConnectors: startupPreferences.accountConnectors } : {}),
    ...(startupPreferences.promptInjection
      ? { promptInjection: startupPreferences.promptInjection }
      : {}),
    ...(startupPreferences.phoneControl ? { phoneControl: startupPreferences.phoneControl } : {}),
    ...(startupPreferences.gitAgentPolicy ? { gitAgentPolicy: startupPreferences.gitAgentPolicy } : {}),
    ...(startupPreferences.appleData ? { appleData: startupPreferences.appleData } : {}),
    ...(startupPreferences.workspaceInstructions
      ? { workspaceInstructions: startupPreferences.workspaceInstructions }
      : {}),
    ...(startupPreferences.tasteInstructionSnapshot ? { tasteInstructionSnapshot: startupPreferences.tasteInstructionSnapshot } : {}),
    ...(startupPreferences.outputStyle ? { outputStyle: startupPreferences.outputStyle } : {}),
    ...(startupPreferences.inheritedContext
      ? { inheritedContext: startupPreferences.inheritedContext }
      : {}),
    ...(inheritedMcp && inheritedMcpServerList ? { inheritedMcpServers: inheritedMcpServerList } : {}),
    modelContextBudgetStrategy: startupPreferences.modelContextBudgetStrategy,
    autoCompactThresholdPercent: startupPreferences.autoCompactThresholdPercent,
    autoCompactStrategy: startupPreferences.autoCompactStrategy,
    ...(startupPreferences.systemPromptProfile
      ? { systemPromptProfile: startupPreferences.systemPromptProfile }
      : {}),
    attachmentTokenBudget: startupPreferences.attachmentTokenBudget,
    contextHandoffMaxChars: startupPreferences.contextHandoffMaxChars,
    nativeSearchEnhancementsEnabled: startupPreferences.nativeSearchEnhancementsEnabled,
    ...(parentSessionId ? { parentSessionId } : {}),
    persistence: "persistence" in params ? (params.persistence ?? "immediate") : "immediate",
    ...(temporary ? { temporary: true as const } : {}),
    ...(mainAgentProfile
      ? {
          agentProfile: {
            id: mainAgentProfile.id,
            name: mainAgentProfile.name,
            ...(mainAgentProfile.generationDefaults
              ? { generationDefaults: mainAgentProfile.generationDefaults }
              : {}),
          },
        }
      : {}),
    ...(permissionProfile
      ? { permissionProfile: { id: permissionProfile.id, name: permissionProfile.name } }
      : {}),
    protocolEventSequences: new Map(),
    protocolToolInputTransmissions: new Map(),
    stateRevision: 0,
    taskType,
    traceContext,
    updatedAt: now,
    workspace,
  };
  const unsubscribeSessionEvents = app.runtime.subscribeEvents({
    onSessionEvent: (event) => onSessionEvent(context, record, event),
  });
  record.unsubscribe = () => {
    unsubscribeSessionEvents();
  };
  // Bind Session, for automation-port Read this session in real time model/mode/thought.
  ownSessionRecord = record;
  return record;
}

async function readPersistedSessionMessages(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<MessageWithParts[]> {
  return await (context.deps.sessionStore?.messages({
    sessionID: sessionId as SessionId,
  }) ?? []);
}

function derivePersistedSessionMode(
  messages: readonly MessageWithParts[],
): OrvletSessionCreateParams["mode"] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const info = messages[index]?.info;
    if (info?.role === "assistant" && isOrvletSessionMode(info.mode)) return info.mode;
  }
  return undefined;
}

function isOrvletSessionMode(
  value: unknown,
): value is NonNullable<OrvletSessionCreateParams["mode"]> {
  return (
    value === "plan" ||
    value === "build" ||
    value === "edit" ||
    value === "yolo" ||
    value === "auto"
  );
}

function toRuntimeModelSelection(
  model: OrvletSessionCreateParams["model"],
): ModelSelection | undefined {
  if (!model) return undefined;
  return {
    modelId: model.modelId,
    providerId: model.providerId,
    ...(model.options ? { options: model.options } : {}),
  };
}

interface SnapshotPhaseDurationsMs {
  contextUsageBreakdownEvents: number;
  eventSeq: number;
  goalVerificationEvents: number;
  persistedMessages: number;
  persistedSession: number;
  rewindEvents: number;
  target: number;
  todos: number;
  buildSnapshot: number;
}

interface SnapshotWithDiagnostics {
  snapshot: Awaited<ReturnType<typeof buildSessionSnapshot>>;
  phaseDurationsMs: SnapshotPhaseDurationsMs;
}

async function snapshot(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  knownSession?: SessionInfo | null,
  options: {
    messageLimit?: number;
    modelAvailability?: "all" | "current";
  } = {},
) {
  return (await snapshotWithDiagnostics(context, record, knownSession, options)).snapshot;
}

async function snapshotWithDiagnostics(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  knownSession?: SessionInfo | null,
  options: {
    messageLimit?: number;
    modelAvailability?: "all" | "current";
  } = {},
): Promise<SnapshotWithDiagnostics> {
  const snapshotStartedAt = Date.now();
  const phaseDurationsMs: SnapshotPhaseDurationsMs = {
    contextUsageBreakdownEvents: 0,
    eventSeq: 0,
    goalVerificationEvents: 0,
    persistedMessages: 0,
    persistedSession: 0,
    rewindEvents: 0,
    target: 0,
    todos: 0,
    buildSnapshot: 0,
  };
  const measureSnapshotPhase = async <T>(
    phase: keyof Omit<SnapshotPhaseDurationsMs, "buildSnapshot">,
    read: () => Promise<T>,
  ): Promise<T> => {
    const phaseStartedAt = Date.now();
    try {
      return await read();
    } finally {
      phaseDurationsMs[phase] = Date.now() - phaseStartedAt;
    }
  };
  const [
    eventSeq,
    persistedMessages,
    session,
    rewindEvents,
    persistedTarget,
    persistedTodos,
    persistedGoalVerificationEvents,
    persistedContextUsageBreakdownEvents,
  ] = await Promise.all([
    measureSnapshotPhase("eventSeq", () =>
      getProtocolEventSeq(context, record, record.deliveryKind),
    ),
    measureSnapshotPhase("persistedMessages", () => readSessionMessages(context, record)),
    knownSession === undefined
      ? measureSnapshotPhase("persistedSession", () =>
          getPersistedSession(context, record.app.sessionId),
        )
      : knownSession,
    measureSnapshotPhase("rewindEvents", () => readSessionRewindEvents(record)),
    measureSnapshotPhase("target", () => readSnapshotTarget(context, record)),
    measureSnapshotPhase("todos", () => readSnapshotTodos(context, record)),
    measureSnapshotPhase("goalVerificationEvents", () =>
      readSessionTargetCompletionVerificationEvents(context, record),
    ),
    measureSnapshotPhase("contextUsageBreakdownEvents", () =>
      readSessionContextUsageBreakdownEvents(record),
    ),
  ]);
  const messages = projectActiveSessionMessages(persistedMessages, session, rewindEvents);
  const buildStartedAt = Date.now();
  const builtSnapshot = await buildSessionSnapshot({
    app: record.app,
    deliveryKind: record.deliveryKind,
    eventSeq,
    fallbackCreatedAt: record.createdAt,
    fallbackUpdatedAt: record.updatedAt,
    lastError: record.restoreWarning,
    messages: limitMessages(messages, options.messageLimit),
    modelAvailability: options.modelAvailability,
    persistedContextUsageBreakdownEvents,
    persistedGoalVerificationEvents,
    session,
    slashCommandOptions: {
      // session snapshot of `/` The catalogue and workspace presentation The same grey conclusion must be made
      // Otherwise, the closed down-side panel can also be seen `workflow`.
      dynamicWorkflowEnabled: context.appRuntimePreferences.dynamicWorkflowEnabled,
      env: context.deps.env,
      logger: context.logger,
    },
    stateRevision: record.stateRevision,
    target: persistedTarget,
    todos: persistedTodos,
    workspace: record.workspace,
  });
  phaseDurationsMs.buildSnapshot = Date.now() - buildStartedAt;
  const totalDurationMs = Date.now() - snapshotStartedAt;
  if (totalDurationMs >= SLOW_SNAPSHOT_LOG_THRESHOLD_MS) {
    // SSH slowly focus on the scene session snapshot, But the old journal only takes time.
    // Recording sub-stages when exceeding the curve value, it is easy to distinguish sqlite Waiting, reading and projection to build.
    context.logger?.warn("Orvlet Protocol session snapshot slow", {
      durationMs: totalDurationMs,
      event: "orvlet_protocol.session_snapshot.slow",
      messageCount: messages.length,
      module: "bootstrap.orvlet_protocol",
      phaseDurationsMs,
      sessionId: record.app.sessionId,
      status: "completed",
      workspaceKey: record.workspace.workspaceKey,
      workspacePath: record.workspace.workspacePath,
    });
  }
  return { snapshot: builtSnapshot, phaseDurationsMs };
}

async function readSnapshotTarget(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
) {
  try {
    return await record.app.readTarget();
  } catch (error) {
    // goal is session_target the permanent business status; snapshot The rest of failure cannot be silent
    // otherwise UI Thinking wrong about history session There is no goal. here is the operating time projection and record the log of the agreement.
    context.logger?.warn("Failed to read persisted session goal for protocol snapshot", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "orvlet_protocol.snapshot.target_read_failed",
      sessionId: record.app.sessionId,
    });
    return undefined;
  }
}

async function readSnapshotTodos(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
) {
  try {
    return await record.app.readTodos();
  } catch (error) {
    // todo is DB Authority in short-term plans; if recovery read failure, UI You need to see a clear log
    // But the agreement snapshot It is still possible to continue to restore the first screen with the history of the message.
    context.logger?.warn("Failed to read persisted session todos for protocol snapshot", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "orvlet_protocol.snapshot.todos_read_failed",
      sessionId: record.app.sessionId,
    });
    return [];
  }
}

async function readSessionTargetCompletionVerificationEvents(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
): Promise<SessionEvent[]> {
  const sessionStore = context.deps.sessionStore;
  if (!sessionStore?.sessionEntries) {
    return [];
  }
  try {
    const entries = await sessionStore.sessionEntries({
      sessionID: record.app.sessionId as SessionId,
      type: SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
    });
    return entries
      .map((entry, index) =>
        sessionEntryToTargetCompletionVerificationEvent(entry, record.app.sessionId, index),
      )
      .filter((event): event is SessionEvent => event !== null);
  } catch (error) {
    // goal verifier timeline is UI Rounded persistent facts; reading fails cannot affect
    // session The subject is recovered, but it must leave the log, otherwise it is hard to check the loss of the group after the cold start.
    context.logger?.warn("Failed to read persisted goal verification entries", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "orvlet_protocol.snapshot.goal_verification_entries_read_failed",
      sessionId: record.app.sessionId,
    });
    return [];
  }
}

function sessionEntryToTargetCompletionVerificationEvent(
  entry: {
    id: string;
    sessionID: SessionId;
    time: { created: number; updated: number };
    data: unknown;
  },
  fallbackSessionId: string,
  index: number,
): SessionEvent | null {
  const data = asRecord(entry.data);
  const payload = readTargetCompletionVerificationPayload(data.payload);
  if (!payload) {
    return null;
  }
  const eventId = stringValue(data.eventId) ?? entry.id;
  const traceId = stringValue(data.traceId) ?? "trace_restored_goal_verification";
  const turnId = stringValue(data.turnId);
  return {
    id: eventId as EventId,
    payload,
    sequenceNumber: numberValue(data.sequenceNumber) ?? index + 1,
    sessionId: (entry.sessionID ?? fallbackSessionId) as SessionId,
    timestamp: new Date(entry.time.updated || entry.time.created),
    traceId: traceId as TraceId,
    ...(turnId ? { turnId: turnId as TurnId } : {}),
    type: SessionEventType.TargetCompletionVerification,
  };
}

function readTargetCompletionVerificationPayload(
  value: unknown,
): TargetCompletionVerificationPayload | null {
  const record = asRecord(value);
  const targetId = stringValue(record.targetId);
  const verificationId = stringValue(record.verificationId);
  const status = stringValue(record.status);
  if (!targetId || !verificationId || !isTargetCompletionVerificationStatus(status)) {
    return null;
  }
  const verification = asGoalCompletionVerification(record.verification);
  const goalIteration = numberValue(record.goalIteration);
  const anchorAssistantMessageId = stringValue(record.anchorAssistantMessageId);
  const anchorTurnId = stringValue(record.anchorTurnId);
  return {
    targetId,
    verificationId,
    status,
    ...(verification ? { verification } : {}),
    ...(goalIteration ? { goalIteration } : {}),
    ...(anchorAssistantMessageId
      ? { anchorAssistantMessageId: anchorAssistantMessageId as MessageId }
      : {}),
    ...(anchorTurnId ? { anchorTurnId: anchorTurnId as TurnId } : {}),
  };
}

function isTargetCompletionVerificationStatus(
  status: string | undefined,
): status is TargetCompletionVerificationPayload["status"] {
  return (
    status === "started" ||
    status === "completed" ||
    status === "failed_closed" ||
    status === "cancelled"
  );
}

function asGoalCompletionVerification(
  value: unknown,
): TargetCompletionVerificationPayload["verification"] | undefined {
  const record = asRecord(value);
  if (typeof record.passed !== "boolean") {
    return undefined;
  }
  const reason = stringValue(record.reason);
  if (!reason) {
    return undefined;
  }
  return {
    nextAction: stringValue(record.nextAction),
    passed: record.passed,
    reason,
  };
}

function limitMessages<T>(messages: T[], limit?: number): T[] {
  return limit && limit > 0 ? messages.slice(-limit) : messages;
}

async function readSessionMessages(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
) {
  if (!context.deps.sessionStore) return [];
  return await context.deps.sessionStore.messages({
    sessionID: record.app.sessionId as SessionId,
  });
}

async function readSessionContextUsageBreakdownEvents(
  record: OrvletProtocolSessionRecord,
): Promise<SessionEvent[]> {
  const events = await record.eventStore.getEvents(record.app.sessionId as SessionId);
  return events.filter((event) => event.type === SessionEventType.ModelComplete);
}

async function readActiveSessionMessages(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
): Promise<MessageWithParts[]> {
  const [messages, session, rewindEvents] = await Promise.all([
    readSessionMessages(context, record),
    getPersistedSession(context, record.app.sessionId),
    readSessionRewindEvents(record),
  ]);
  return projectActiveSessionMessages(messages, session, rewindEvents);
}

async function readSessionRewindEvents(
  record: OrvletProtocolSessionRecord,
): Promise<SessionEvent[]> {
  const events = await record.eventStore.getEvents(record.app.sessionId as SessionId);
  return events.filter((event) => event.type === SessionEventType.RewindTriggered);
}

function projectActiveSessionMessages(
  messages: MessageWithParts[],
  session: SessionInfo | null | undefined,
  rewindEvents: readonly SessionEvent[],
): MessageWithParts[] {
  const activeConversationRewinds: ActiveConversationRewindPayload[] = [];
  const sessionRewindPayload = activeConversationRewindPayloadFromSession(session);
  if (sessionRewindPayload) {
    activeConversationRewinds.push(sessionRewindPayload);
  }
  let activeMessages = applyRewindBranch(messages, messages, {
    createdMessageId: sessionRewindPayload?.createdMessageId,
    keptMessageIds: session?.revert?.keptMessageIDs,
    targetMessageId: sessionRewindPayload?.targetMessageId,
  });

  for (const event of rewindEvents) {
    const payload = parseActiveConversationRewindPayload(event);
    if (!payload?.targetMessageId) {
      continue;
    }
    activeConversationRewinds.push(payload);
    activeMessages = applyRewindBranch(activeMessages, messages, payload);
  }

  return filterRewindCommandAckMessages(activeMessages, activeConversationRewinds);
}

type ActiveConversationRewindPayload = {
  createdMessageId: MessageId;
  targetMessageId: MessageId;
};

function activeConversationRewindPayloadFromSession(
  session: SessionInfo | null | undefined,
): ActiveConversationRewindPayload | null {
  const createdMessageId = session?.revert?.createdMessageID;
  const targetMessageId = session?.revert?.targetMessageID;
  if (!createdMessageId || !targetMessageId) {
    return null;
  }
  return { createdMessageId, targetMessageId };
}

function parseActiveConversationRewindPayload(
  event: SessionEvent,
): ActiveConversationRewindPayload | null {
  try {
    const payload = parseRewindTriggeredPayload(event.payload);
    if (
      payload.strategy !== RewindStrategy.ActiveChain ||
      (payload.scope !== RewindScope.Conversation && payload.scope !== RewindScope.Both) ||
      !payload.createdMessageId ||
      !payload.targetMessageId
    ) {
      // core Will be unavailable rewind Recorded unavailable event, No such events createdMessageId.
      // It is not new active branch At the beginning point, the protocol projections cannot cut the message with it, otherwise the continuous editing will empty the visible message.
      return null;
    }
    return {
      createdMessageId: payload.createdMessageId,
      targetMessageId: payload.targetMessageId,
    };
  } catch {
    return null;
  }
}

function filterRewindCommandAckMessages(
  messages: MessageWithParts[],
  activeConversationRewinds: readonly ActiveConversationRewindPayload[],
): MessageWithParts[] {
  if (activeConversationRewinds.length === 0) {
    return messages;
  }
  const targetByNoticeMessageId = new Map<MessageId, MessageId>();
  for (const rewind of activeConversationRewinds) {
    targetByNoticeMessageId.set(rewind.createdMessageId, rewind.targetMessageId);
  }
  return messages.filter((message) => !isRewindCommandAckMessage(message, targetByNoticeMessageId));
}

function isRewindCommandAckMessage(
  message: MessageWithParts,
  targetByNoticeMessageId: ReadonlyMap<MessageId, MessageId>,
): boolean {
  if (message.info.role !== "assistant") {
    return false;
  }
  const targetMessageId = targetByNoticeMessageId.get(message.info.parentID);
  if (!targetMessageId) {
    return false;
  }
  const text = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
  const ackText = `Rewound conversation to before message ${targetMessageId}.`;
  // within `/rewind conversation <messageId>` Successful feedback may be projected by old events
  // assistant It’s just an editing/Repeat the control command ACK, The update or recovery cannot be rendered to the user.
  return text === ackText || text.endsWith(`\n${ackText}`);
}

function isUserVisibleSessionMessage(message: MessageWithParts): boolean {
  if (message.info.role !== "user") {
    return true;
  }
  const policy = getConversationMessageProjectionPolicy(message);
  return policy === "realUserInput" || policy === "timelineOnly";
}

function applyRewindBranch(
  activeMessages: MessageWithParts[],
  allMessages: MessageWithParts[],
  options: {
    createdMessageId?: MessageId;
    keptMessageIds?: readonly MessageId[];
    targetMessageId?: MessageId;
  },
): MessageWithParts[] {
  if (!options.targetMessageId) {
    return activeMessages;
  }

  if (options.keptMessageIds) {
    // continuously rewind Then, in the book target The front is not equal active branch the pre-sign.
    // Priority use runtime in rewind Preserved at that time keptMessageIDs, Avoid the old branch snapshot/readMessages The resurrection.
    const messagesById = new Map(allMessages.map((message) => [message.info.id, message]));
    const keptMessages = options.keptMessageIds
      .map((messageId) => messagesById.get(messageId))
      .filter((message): message is MessageWithParts => message !== undefined);
    if (!options.createdMessageId) {
      return keptMessages;
    }

    const createdIndex = allMessages.findIndex(
      (message) => message.info.id === options.createdMessageId,
    );
    return createdIndex >= 0 ? [...keptMessages, ...allMessages.slice(createdIndex)] : keptMessages;
  }

  const targetIndex = activeMessages.findIndex(
    (message) => message.info.id === options.targetMessageId,
  );
  if (targetIndex < 0) {
    return activeMessages;
  }
  const keptMessages = activeMessages.slice(0, targetIndex);
  if (!options.createdMessageId) {
    return keptMessages;
  }

  const createdIndex = allMessages.findIndex(
    (message) => message.info.id === options.createdMessageId,
  );
  if (createdIndex < 0) {
    return keptMessages;
  }

  // conversation rewind The persistence book will keep the old branch that is rolled back.
  // UI snapshot/readMessages must be projected active branch, Otherwise, the re-edit will see the original and new messages at the same time.
  return [...keptMessages, ...allMessages.slice(createdIndex)];
}

async function getPersistedSession(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<SessionInfo | null> {
  const sessionStore = context.deps.sessionStore;
  if (!sessionStore) return null;
  const session = await sessionStore.getSession(sessionId as SessionId);
  if (!session) return null;
  // Cold recovery first session.path create runtime, The old version must be cleaned before the materialization identity/cwd Mix the data.
  return await repairPersistedRemoteSessionPaths(sessionStore, session, {
    onPersistenceFailure: (error) => {
      context.logger?.warn("Session path repair persistence failed; using in-memory repair", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "orvlet_protocol.session.path_repair.persist_failed",
        sessionId,
      });
    },
  });
}

/**
 * Purely configuration mutation reason: Only change the session type, not the user activity.
 * and isConfigOnlySessionEvent the same decision — record.updatedAt is sessions-index
 * lastActivityAt / snapshot.session.updatedAt (task index The source of fact,
 * Cut the model/Thinking the depth/Cut modes cannot put the task top to the top of the list.
 */
const CONFIG_ONLY_MUTATION_REASONS = new Set([
  "model_changed",
  "thought_level_changed",
  "mode_changed",
]);

export async function afterStateMutation(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  reason: string,
) {
  if (!record.activeAbortController) {
    // provider registry Maybe in turn Delete the current model during the operation. the request cannot be rewrite during the update; turn/compact/
    // goal continuation Released active lock After unification passes this security boundary and immediately complete the same Agent fallback,
    // No need to wait for the user to send the next time, and no need to resume the responsibility to the user renderer.
    await ensureSessionModelAvailable(context, record);
  }
  record.stateRevision++;
  const configOnlyMutation = CONFIG_ONLY_MUTATION_REASONS.has(reason);
  if (!configOnlyMutation) {
    record.updatedAt = Date.now();
  }
  const stateSnapshot = await snapshot(context, record, undefined, {
    modelAvailability: "current",
  });
  emitStateUpdated(context, record, reason, stateSnapshot.settings);
  return stateSnapshot;
}

function afterPromptAccepted(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  reason: string,
) {
  record.stateRevision++;
  record.updatedAt = Date.now();
  emitStateUpdated(context, record, reason, { status: "running" });
  return {
    accepted: true as const,
    sessionId: record.app.sessionId,
    stateRevision: record.stateRevision,
  };
}

function emitStateUpdated(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
  reason: string,
  patch: unknown,
): void {
  const notification: OrvletStateUpdatedNotification = {
    patch,
    reason,
    revision: record.stateRevision,
    scope: "session",
    sessionId: record.app.sessionId,
    type: "state.updated",
    workspace: record.workspace,
  };
  context.notify({ method: "state.updated", params: notification });
}
