import {
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  type OrvletDeliveryKind,
  type OrvletSessionInfo,
  type OrvletSessionKind,
  type OrvletSessionSettingsState,
  type OrvletSessionStateSnapshot,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type {
  MessageWithParts,
  SessionEvent,
  SessionGoal,
  SessionInfo,
  SessionProjection,
  TodoItem,
} from "@orvlet/contracts";
import type { OrvletApp } from "../app/types.js";
import { formatProtocolModelSelection, optionalModelSelectionFromString } from "./model-mapper.js";
import { listProtocolSlashCommands, type ListProtocolSlashCommandsOptions } from "./slash-commands.js";
import { mapSnapshotMessages } from "./session-snapshot-media.js";
import { mapSessionProjection, mapRuntimeState } from "./session-runtime-mapping.js";
import { positiveInteger } from "./session-mapper-values.js";
import {
  mergePersistedGoalVerificationEvents,
  withGoalSummaryTitleFallback,
  mapSessionGoal,
  mapTodoItem,
} from "./session-goal-history.js";
import { buildGoalStats, buildTodoGroups } from "./session-goal-stats.js";



export async function buildSessionSnapshot(input: {
  app: OrvletApp;
  deliveryKind?: OrvletDeliveryKind;
  eventSeq: number;
  fallbackCreatedAt?: number;
  fallbackUpdatedAt?: number;
  lastError?: SessionProjection["lastError"];
  messages: MessageWithParts[];
  modelAvailability?: "all" | "current";
  persistedGoalVerificationEvents?: SessionEvent[];
  persistedContextUsageBreakdownEvents?: SessionEvent[];
  session?: SessionInfo | null;
  stateRevision: number;
  slashCommandOptions?: ListProtocolSlashCommandsOptions;
  target?: SessionGoal | null;
  todos?: TodoItem[];
  workspace: OrvletWorkspaceRef;
}): Promise<OrvletSessionStateSnapshot> {
  const runtimeProjection = await input.app.runtime.getProjection();
  const activeTurn = input.app.runtime.getActiveTurnInfo();
  const persistedGoalProjection = mergePersistedGoalVerificationEvents(
    runtimeProjection,
    input.persistedGoalVerificationEvents ?? [],
    input.target === undefined ? runtimeProjection.target : input.target,
  );
  // runtime projection is a runtime eventStore reducer; when restoring a historical session, the time may not be accurate.
  // target_changed event: the session_target table is the authority for goal status; the snapshot must use the value read from the DB.
  const projectionWithoutTitleFallback =
    input.target === undefined && input.lastError === undefined
      ? persistedGoalProjection
      : {
          ...persistedGoalProjection,
          ...(input.target === undefined ? {} : { target: input.target }),
          ...(input.lastError === undefined ? {} : { lastError: input.lastError }),
        };
  const projection = withGoalSummaryTitleFallback(
    projectionWithoutTitleFallback,
    input.session,
    input.messages,
  );
  const messages = await mapSnapshotMessages(input.app, input.messages);
  return {
    messages,
    projection: mapSessionProjection(projection),
    protocol: {
      name: ORVLET_PROTOCOL_NAME,
      version: ORVLET_PROTOCOL_VERSION,
    },
    runtime: mapRuntimeState({
      activeTurn,
      deliveryKind: input.deliveryKind,
      eventSeq: input.eventSeq,
      messages: input.messages,
      persistedContextUsageBreakdownEvents: input.persistedContextUsageBreakdownEvents,
      projection,
      stateRevision: input.stateRevision,
    }),
    session: mapSessionInfo({
      app: input.app,
      fallbackCreatedAt: input.fallbackCreatedAt,
      fallbackUpdatedAt: input.fallbackUpdatedAt,
      projection,
      session: input.session,
      workspace: input.workspace,
    }),
    settings: await mapSessionSettings(input.app, {
      currentModelContextWindow: projection.contextWindow,
      modelAvailability: input.modelAvailability,
    }),
    slashCommands: await listProtocolSlashCommands({
      ...input.slashCommandOptions,
      workingDirectory: input.workspace.workspacePath,
    }),
    goalStats: buildGoalStats(projection, input.messages),
    todos: input.todos?.map(mapTodoItem) ?? [],
    todoGroups: buildTodoGroups(input.messages, input.todos ?? [], projection),
  };
}

export async function mapSessionSettings(
  app: OrvletApp,
  options: {
    currentModelContextWindow?: number;
    modelAvailability?: "all" | "current";
  } = {},
): Promise<OrvletSessionSettingsState> {
  const thoughtLevels = app.listThoughtLevels();
  const rawCurrentThoughtLevel = app.getThoughtLevel();
  // setModel after runtime It may be a short time for a model thoughtLevel.
  // protocol snapshot is UI/Tested common facts sources, cannot be returned not in the current model optional list current.
  const currentThoughtLevel =
    rawCurrentThoughtLevel && thoughtLevels.includes(rawCurrentThoughtLevel)
      ? rawCurrentThoughtLevel
      : undefined;
  const rawDefaultThoughtLevel = app.getDefaultThoughtLevel();
  const defaultThoughtLevel =
    rawDefaultThoughtLevel && thoughtLevels.includes(rawDefaultThoughtLevel)
      ? rawDefaultThoughtLevel
      : undefined;
  const currentModel = app.getModel();
  const currentModelOption = app.getCurrentModelOption?.();
  const availableModels =
    options.modelAvailability === "current"
      ? currentModelOption
        ? [
            {
              ...currentModelOption,
              contextWindow:
                positiveInteger(options.currentModelContextWindow) ??
                currentModelOption.contextWindow,
            },
          ]
        : app
            .listModels()
            .filter((candidate) => formatProtocolModelSelection(candidate.ref) === currentModel)
      : app.listModels();
  return {
    mode: {
      current: app.getMode(),
    },
    model: {
      // app/stdio under the scene provider catalog It belongs app It should not be followed every time session/read,
      // setModel Return to the full model market; session settings It is only necessary to express the current operating model.
      available: availableModels,
      // Session The original option is the basis for the subsequent input analysis; the string and the file after filtering will lose the original intention.
      // current Allow temporary non-executability and display/Efficiency of the public Selection View to decide.
      current: app.runtime.getSessionModelSelection(),
      lastUsed: optionalModelSelectionFromString(currentModel),
    },
    permission: {
      mode: app.getMode(),
    },
    thoughtLevel: {
      available: thoughtLevels.map((level) => ({ label: level, value: level })),
      current: currentThoughtLevel,
      // The Cloud reasoning.defaultLevel It exists only in the model facts, old settings
      // Not carrying default archives, UI in current Only a mistake in time available[0].
      ...(defaultThoughtLevel ? { defaultLevel: defaultThoughtLevel } : {}),
      enabled: thoughtLevels.length > 0,
    },
  };
}

export function mapSessionInfo(input: {
  app?: Pick<OrvletApp, "getMode" | "getModel" | "sessionId" | "traceId">;
  fallbackCreatedAt?: number;
  fallbackUpdatedAt?: number;
  projection?: SessionProjection;
  session?: SessionInfo | null;
  taskType?: SessionInfo["taskType"];
  parentSessionId?: string;
  workspace: OrvletWorkspaceRef;
}): OrvletSessionInfo {
  const sessionId = String(input.session?.id ?? input.app?.sessionId ?? "unknown");
  // Just created protocol session It may not be permanent session and yeah.
  // at this time runtime projection The time may be inherited workspace Preheating draft, cannot be officially session The time.
  const createdAt =
    input.session?.time.created ??
    input.fallbackCreatedAt ??
    input.projection?.createdAt.getTime() ??
    Date.now();
  const updatedAt =
    input.session?.time.updated ??
    input.fallbackUpdatedAt ??
    input.projection?.updatedAt.getTime() ??
    createdAt;
  return {
    archivedAt: input.session?.time.archived,
    createdAt,
    mode: input.projection?.mode ?? input.app?.getMode?.() ?? "build",
    model: input.app ? optionalModelSelectionFromString(input.app.getModel()) : undefined,
    // specs/composer-resume-session.md: old agents omit it; readers treat that as app.
    origin: input.session?.origin ?? "app",
    parentSessionId: input.session?.parentID ?? input.parentSessionId,
    traceId: input.session?.traceID ?? input.app?.traceId,
    sessionId,
    sessionKind: (input.session?.taskType ?? input.taskType ?? "interactive") as OrvletSessionKind,
    status: input.projection?.status ?? "idle",
    target: mapSessionGoal(input.projection?.target),
    title: input.session?.title ?? "",
    titleSource: input.session?.titleSource,
    updatedAt,
    workspace: preservePersistedSessionWorkspace(input.workspace, input.session),
  };
}

function preservePersistedSessionWorkspace(
  workspace: OrvletWorkspaceRef,
  session?: SessionInfo | null,
): OrvletWorkspaceRef {
  const explicitIdentity = workspace.workspaceIdentity?.trim();
  if (explicitIdentity) {
    return explicitIdentity === workspace.workspaceIdentity &&
      workspace.workspaceKey === explicitIdentity
      ? workspace
      : {
          ...workspace,
          workspaceIdentity: explicitIdentity,
          workspaceKey: explicitIdentity,
        };
  }
  const persistedIdentity = session?.workspaceID?.trim();
  if (persistedIdentity && persistedIdentity !== workspace.workspacePath) {
    return {
      ...workspace,
      workspaceIdentity: persistedIdentity,
      workspaceKey: persistedIdentity,
    };
  }
  return workspace;
}

export { mapSessionEvent } from "./session-event-mapping.js";
export { mapSessionEventForProtocol } from "./session-event-mapping.js";
export { mapSessionEvents } from "./session-event-mapping.js";
export { shouldExposeSessionEventToProtocol } from "./session-event-mapping.js";
export { resolveSessionContextUsage } from "./session-context-usage.js";
