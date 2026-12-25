// Command group configuration: switchModelConfig (ported from the old server-operations.switchModelConfig)
// + switchCollaborationMode (additive, selection of UI modes)
// + applyRequestedSessionConfig (consumes parts of createSession.config).
// Each command group is contained in one file: a pure handler function (host, envelope) → CommandResult | undefined,
// Core decision logic (app.setModel / app.setMode / runtime.emit*), without the old protocol op.
import type { CollaborationMode, ModelSelection } from "@orvlet/contracts";
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { V4CommandNoopError } from "../../v4-gateway.js";
import { runSessionModelConfigMutation } from "../../model-config-mutation.js";
import {
  applyTaskFastModeToRecord,
  applyTaskServiceTierToRecord,
  V4TaskFastModeUnavailableError,
  V4TaskServiceTierUnavailableError,
} from "./task-fast-mode.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

/** The reasonCode for a noop when the value is set to the same value. */
const CONFIG_UNCHANGED = "config.unchanged";

/**
 * The target provider is not present in the current environment registry. The gateway reports it as a failed ACK;
 * callers need to update the current environment's provider config, not the host snapshot held by the worker.
 */
class V4ProviderNotInRegistryError extends Error {
  readonly reasonCode = "provider.notInRegistry";
  constructor(providerId: string) {
    super(`provider "${providerId}" is not in the workspace model registry`);
  }
}

/**
 * Verifies that the target model provider exists in the current environment registry. `applied:false` is turned into
 * a structural error (gateway → failed ACK). The host keeps the old behavior when no entry is injected.
 */
async function ensureProviderClientReady(
  host: V4CommandCoreHost,
  sessionId: string,
  providerId: string,
): Promise<void> {
  if (!host.ensureProviderAvailable) return;
  const outcome = await host.ensureProviderAvailable(sessionId, providerId);
  if (!outcome.available && outcome.reason === "provider_not_in_registry") {
    throw new V4ProviderNotInRegistryError(providerId);
  }
  // The other session_not_found reason: requireRecord is already checked on the handler side; a theoretical failure;
  // Don't swallow it (let it throw): setModel already took a path/recorded the error, to avoid a misleading location.
}

function createModelSelection(provider: string, model: string, thought: string | undefined) {
  return {
    providerId: provider,
    modelId: model,
    ...(thought ? { options: { reasoningLevel: thought } } : {}),
  };
}

function resolvedModelSelection(record: V4SessionRecordView, provider: string, model: string, thought: string | undefined) {
  const selection = createModelSelection(provider, model, thought);
  // Models without a reasoning control still require the registry's canonical disabled level.
  return record.app.completeModelSelection?.(selection) ?? selection;
}

function readActualThought(
  record: V4SessionRecordView,
  fallbackSelection?: ModelSelection,
): string {
  const thought = record.app.getThoughtLevel();
  if (thought !== undefined) return thought;
  return fallbackSelection?.options?.reasoningLevel ?? "";
}

/** switchCollaborationMode command value range (same source as command.ts z.enum; auto is not a user-provided value, so it cannot be included). */
const SWITCHABLE_MODES: ReadonlySet<string> = new Set(["build", "edit", "plan", "yolo"]);

/**
 * switchModelConfig: changes the session model option. When a cross-model app.setModel changes provider client + model,
 * or when the model change is purely a thinking-depth shift, a ModelSelected is supplemented — v4 projects the config region
 * as updated and marks it modelChanged (reducer onModelSelected).
 *
 * Behavioral notes: unlike the old protocol route, there is no active-turn guard (switches are also allowed during operation), and there is no consistency requirement here.
 */
async function switchModelConfig(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["switchModelConfig"];
  const record = requireRecord(host, envelope.sessionId);
  return runSessionModelConfigMutation(record.app, async () => {
    // `previous` must be within a series of critical sections, set before `setModel`. The registry fallback may be in this order.
    // Before reading the line, it terminates `previous`, yielding the noop event order, split from the runtime's real value.
    const previousSelection = record.app.runtime.getSessionModelSelection();
    const previousModelSelection =
      previousSelection &&
      createModelSelection(
        previousSelection.providerId,
        previousSelection.modelId,
        previousSelection.options?.reasoningLevel,
      );
    const previousThought = readActualThought(record, previousSelection);
    const modelIdentityChanged =
      previousSelection?.providerId !== payload.provider ||
      previousSelection?.modelId !== payload.model;
    const requestedThought = payload.thought.trim();
    const thoughtChanged =
      Boolean(requestedThought) && requestedThought !== previousSelection?.options?.reasoningLevel;
    const selectionNeedsCompletion = !previousSelection?.options?.reasoningLevel;
    // Value exchange: in the runtime, current value → noop ACK (config.unchanged),
    // not to accepted the silence sweat — after the seed.” UI showing value = runtime the real value is established
    // The client uses this to distinguish between "in force" and "is actually this value".
    if (!modelIdentityChanged && !thoughtChanged && !selectionNeedsCompletion) {
      throw new V4CommandNoopError(CONFIG_UNCHANGED);
    }
    // setModel Previous by Current Environment Registry Confirming the goal Provider Available .
    await ensureProviderClientReady(host, record.app.sessionId, payload.provider);
    let actualThought = previousThought;
    let nextModelSelection: ModelSelection;
    if (modelIdentityChanged) {
      const result = await record.app.setModel(`${payload.provider}/${payload.model}`);
      actualThought = result.thoughtLevel ?? readActualThought(record);
      if (requestedThought && record.app.listThoughtLevels().includes(requestedThought)) {
        // The user, even if the display has selected the same archive as the default value, is also a pin. must be called setter let
        // Session Selection Keep this clear sheet, not because effective The value of the intention is the same.
        const thoughtResult = await record.app.setThoughtLevel(requestedThought);
        actualThought = thoughtResult.thoughtLevel;
      }
      nextModelSelection = resolvedModelSelection(
        record,
        payload.provider,
        payload.model,
        actualThought || undefined,
      );
    } else if (requestedThought) {
      // provider/model The same means that the user is clear thought; The illegal value fails before any model changes.
      const result = await record.app.setThoughtLevel(requestedThought);
      actualThought = result.thoughtLevel;
      nextModelSelection = createModelSelection(payload.provider, payload.model, actualThought);
    } else {
      nextModelSelection = resolvedModelSelection(record, payload.provider, payload.model, actualThought || undefined);
    }
    await record.app.runtime.emitModelSelected({
      modelSelection: nextModelSelection,
      ...(actualThought ? { effectiveReasoningLevel: actualThought } : {}),
      previousModelSelection,
      supportedThoughtLevels: record.app.listThoughtLevels(),
      // trace The link structure is record (session root trace), Not related to other commands traceId.
      traceContext: record.traceContext,
    });
    return undefined;
  });
}

/**
 * switchCollaborationMode: Change agent Models of cooperation ( plan/build/edit/yolo).
 * app.setMode Unanimously update stand-alone state, persistence and release SessionModeChanged,
 * The command line no longer supplements the second incident,
 * v4 projected reducer onSessionModeChanged According to this update config.mode.
 * Exchange of equal value → noop ACK: The Silence return undefined will be considered accepted, If the seed is missing
 * Prevents UI desync when clicking full access mode.
 * Returning early, the projection still stops in the seed build, The client is not clear, therefore it must be clear ACK.
 */
async function switchCollaborationMode(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["switchCollaborationMode"];
  const record = requireRecord(host, envelope.sessionId);
  const mode = payload.mode as CollaborationMode;
  const previousMode = record.app.getMode();
  if (previousMode === mode && !record.app.runtime.getPlanEnabled()) {
    throw new V4CommandNoopError(CONFIG_UNCHANGED);
  }
  await record.app.setMode(mode);
  return undefined;
}

/**
 * Apply the draft configuration before the first input. The explicit task tier is persisted
 * independently and fails with a typed error if unavailable; other optional configuration retains its existing
 * best-effort handling in createSession. Model and execution-state changes publish their runtime
 * events so the session projection and restart log stay current.
 */
export async function applyRequestedSessionConfig(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  config: NonNullable<CommandPayloadMap["createSession"]["config"]>,
): Promise<void> {
  if (config.serviceTierSelection !== undefined) {
    try {
      const result = await applyTaskServiceTierToRecord(record, config.serviceTierSelection);
      if (result.status === "unavailable") throw new V4TaskServiceTierUnavailableError();
    } catch (error) {
      if (error instanceof V4TaskFastModeUnavailableError) throw error;
      throw new V4TaskServiceTierUnavailableError({ cause: error });
    }
  } else if (config.fastMode !== undefined) {
    try {
      const result = await applyTaskFastModeToRecord(record, config.fastMode);
      if (result.status === "unavailable") {
        throw new V4TaskFastModeUnavailableError();
      }
    } catch (error) {
      if (error instanceof V4TaskFastModeUnavailableError) throw error;
      throw new V4TaskFastModeUnavailableError({ cause: error });
    }
  }

  await runSessionModelConfigMutation(record.app, async () => {
    const previousSelection = record.app.runtime.getSessionModelSelection();
    const previousModelSelection =
      previousSelection &&
      createModelSelection(
        previousSelection.providerId,
        previousSelection.modelId,
        previousSelection.options?.reasoningLevel,
      );
    const previousThought = readActualThought(record, previousSelection);
    const requestedSelection = config.modelSelection;
    const targetProvider =
      requestedSelection?.providerId ?? config.provider?.trim() ?? previousSelection?.providerId;
    const targetModel =
      requestedSelection?.modelId ?? config.model?.trim() ?? previousSelection?.modelId;
    const targetThought =
      requestedSelection?.options?.reasoningLevel ?? config.thought?.trim() ?? "";
    const modelIdentityChanged =
      targetProvider !== previousSelection?.providerId ||
      targetModel !== previousSelection?.modelId;
    const thoughtChanged =
      Boolean(targetThought) &&
      targetThought !==
        (requestedSelection ? previousSelection?.options?.reasoningLevel : previousThought);
    const selectionNeedsCompletion = !previousSelection?.options?.reasoningLevel;
    if (targetProvider && targetModel && (modelIdentityChanged || thoughtChanged || selectionNeedsCompletion)) {
      // The first Provider Not in Registry Time to throw provider.notInRegistry, createSession The capture is low
      // warn (Session holds runtime Lack, not even sitting created), meaning and existing config Application fails consistently.
      await ensureProviderClientReady(host, record.app.sessionId, targetProvider);
      let actualThought = previousThought;
      if (modelIdentityChanged) {
        const result = await record.app.setModel(`${targetProvider}/${targetModel}`);
        actualThought = result.thoughtLevel ?? readActualThought(record);
      }
      if (targetThought && record.app.listThoughtLevels().includes(targetThought)) {
        const result = await record.app.setThoughtLevel(targetThought);
        actualThought = result.thoughtLevel;
      } else if (requestedSelection?.options?.reasoningLevel) {
        // Formally structured Selection The manifestation option must fail-closed; Only old flat config
        // Preserves compatibility when default values are not supported.
        await record.app.setThoughtLevel(targetThought);
      }
      if (modelIdentityChanged || actualThought !== previousThought || selectionNeedsCompletion) {
        // Preheat the draft config Maybe we have a model thought. The target model is not supported
        // setModel Compatible archives that have been analyzed, still publish the target model event, to avoid creating runtime/The project is divided session.
        await record.app.runtime.emitModelSelected({
          modelSelection: resolvedModelSelection(
            record,
            targetProvider,
            targetModel,
            actualThought || undefined,
          ),
          ...(actualThought ? { effectiveReasoningLevel: actualThought } : {}),
          previousModelSelection,
          supportedThoughtLevels: record.app.listThoughtLevels(),
          traceContext: record.traceContext,
        });
      }
    }
  });

  // mode: payload.config.mode is wide string (schema default Compatible), the value area is included here.
  const mode = config.mode;
  if ((mode && SWITCHABLE_MODES.has(mode)) || config.planEnabled !== undefined) {
    await record.app.runtime.setExecutionState(
      {
        ...(mode && SWITCHABLE_MODES.has(mode) ? { mode } : {}),
        ...(config.planEnabled !== undefined ? { planEnabled: config.planEnabled } : {}),
      },
      record.traceContext,
    );
  }

  // followupMode: runtime the lack of province queue (the initial value of the projection is equal), only not the lack of the value of the provision needs to be clearly written —
  // runtime.setFollowupMode Unconditional Guardians (Unconditional Additional Events) "queue" Production is moving delta.
  if (config.followupMode && config.followupMode !== "queue") {
    await record.app.setFollowupMode(config.followupMode);
  }
}

/**
 * switchContextLimit (row 2624): caps this task's context from the next model step, also while a turn runs. The runtime
 * owns the value, persists it and records ModelSelected with the additive `contextLimit`; the same value is a no-op
 * acknowledgement (config.unchanged), like switchModelConfig, so "in force" and "is actually this value" stay distinct.
 */
async function switchContextLimit(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["switchContextLimit"];
  const record = requireRecord(host, envelope.sessionId);
  return runSessionModelConfigMutation(record.app, async () => {
    const result = await record.app.setContextLimit(payload.tokens, { traceContext: record.traceContext });
    if (!result.changed) throw new V4CommandNoopError(CONFIG_UNCHANGED);
    return undefined;
  });
}

export const modelConfigHandlers = { switchContextLimit, switchModelConfig, switchCollaborationMode };
