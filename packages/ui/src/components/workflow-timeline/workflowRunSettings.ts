// ============================================================
// The pure rule of the "bone layer"
// ============================================================
// The ball layer component is only rendered and wired; all its logic lives here: what the run is, how to start, where to start, and what apply does.
// What does a rejected ACK say? A pure function that doesn't touch the store, so it can be poor.

import {
  WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX,
  workflowRunSettingsRejectionReasonSchema,
  type AmendWorkflowRunSettingsPayload,
  type CommandAck,
  type WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { formatModelPickerValue, parseModelPickerValue } from "@/lib/orvletSessionProjection.js";

/**
 * Resolves the current model (hence the name "Session Model"): it prioritizes the session's persisted choice, returning the UI-effective
 * provider / model pair; either may be unreadable or absent.
 */
export function workflowSessionModelOf(
  config:
    | { modelSelection?: { providerId: string; modelId: string }; provider: string; model: string }
    | null
    | undefined,
): { providerId: string; modelId: string } | undefined {
  if (config === null || config === undefined) return undefined;
  const selection = config.modelSelection;
  if (selection !== undefined)
    return { providerId: selection.providerId, modelId: selection.modelId };
  const providerId = config.provider.trim();
  const modelId = config.model.trim();
  return providerId && modelId ? { providerId, modelId } : undefined;
}

/** The sub-agent model in the form: either the session model or a specific model (which may be recorded in the thought archive). */
export type WorkflowRunSettingsModel =
  | { kind: "session" }
  | { kind: "model"; providerId: string; modelId: string; level?: string };

/** Two settings of the form. `bound` is null when the run has no limit of its own (it runs at the ceiling). */
export interface WorkflowRunSettingsDraft {
  model: WorkflowRunSettingsModel;
  bound: number | null;
}

/** The part of the payload that apply delivers (workId is provided by the host). */
export type WorkflowRunSettingsChange = Omit<AmendWorkflowRunSettingsPayload, "workId">;

/**
 * Which runs can be configured:
 * pending / running can (saving or changing the model in the main scene); stopped can, unless overridden by a single modification (its lifetime is the
 * following; errored can (changing the model is the most common repair attempt); completed cannot (each time it is asked it will be removed from the cache, no
 * things will run with the new setting; for runs not in the projection, no settings can be displayed. the host restart with the gray door is overlaid by the caller.
 */
export function isWorkflowRunConfigurable(run: WorkflowRunState | undefined): boolean {
  if (run === undefined) return false;
  switch (run.status) {
    case "pending":
    case "running":
    case "errored":
      return true;
    case "stopped":
      return run.supersededBy === undefined && run.stopReason !== "superseded";
    case "completed":
      return false;
  }
}

/**
 * The run's ceiling: it prefers `run.concurrencyCeiling` (`run-started` always carries it and it is present); for the old CLI that doesn't send it,
 * it falls back to reading its own watermark `concurrency.ceiling`. Unknown — the step runner has no upper limit, no writing hints.
 */
export function workflowRunSettingsCeiling(run: WorkflowRunState): number | undefined {
  return run.concurrencyCeiling ?? run.concurrency?.ceiling;
}

/** Standard series → form model; parsing does not work with the session model, so it is retained as an unparseable specific model. */
export function workflowRunSettingsModelOf(
  canonical: string | undefined,
): WorkflowRunSettingsModel {
  const text = canonical?.trim();
  if (!text) return { kind: "session" };
  try {
    const parsed = parseModelPickerValue(text);
    const level = parsed.options?.reasoningLevel;
    return {
      kind: "model",
      providerId: parsed.providerId,
      modelId: parsed.modelId,
      ...(level === undefined ? {} : { level }),
    };
  } catch {
    return { kind: "model", providerId: "", modelId: text };
  }
}

/** Form model → standard series `providerId/modelId[$level]`; the session model has no string (undefined). */
export function workflowRunSettingsModelCanonical(
  model: WorkflowRunSettingsModel,
): string | undefined {
  if (model.kind === "session") return undefined;
  if (model.providerId === "") return model.modelId;
  return formatModelPickerValue({
    providerId: model.providerId,
    modelId: model.modelId,
    ...(model.level === undefined ? {} : { options: { reasoningLevel: model.level } }),
  });
}

/** Starting point when opening the shell: both are taken from the run's current settings. The boundary falls back to the ceiling when absent (the ceiling may also be unknown, but is null). */
export function initialWorkflowRunSettingsDraft(run: WorkflowRunState): WorkflowRunSettingsDraft {
  const limit = run.concurrency?.limit;
  return {
    model: workflowRunSettingsModelOf(run.subagentModel),
    bound: limit ?? workflowRunSettingsCeiling(run) ?? null,
  };
}

/** Reaching or exceeding the ceiling means "there is no limit of its own." */
function normalizedBound(bound: number | null, ceiling: number | undefined): number | null {
  if (bound === null) return null;
  return ceiling !== undefined && bound >= ceiling ? null : bound;
}

/**
 * What apply does: it only acts on **change**. It compares the three tools the same way: Ignore = models compared by the standard —
 * merely thinking about it has changed the model. Back to session `null`. The value equals the ceiling `null` (removes the run's own limit).
 * Neither thing has changed → undefined (apply is disallowed).
 */
export function workflowRunSettingsChange(
  initial: WorkflowRunSettingsDraft,
  draft: WorkflowRunSettingsDraft,
  ceiling: number | undefined,
): WorkflowRunSettingsChange | undefined {
  const change: WorkflowRunSettingsChange = {};
  const fromModel = workflowRunSettingsModelCanonical(initial.model);
  const toModel = workflowRunSettingsModelCanonical(draft.model);
  if (fromModel !== toModel) change.subagentModel = toModel ?? null;
  const fromBound = normalizedBound(initial.bound, ceiling);
  const toBound = normalizedBound(draft.bound, ceiling);
  if (fromBound !== toBound) change.maxConcurrency = toBound;
  return Object.keys(change).length === 0 ? undefined : change;
}

/** The footprint: The lowest limit 1, The upper roof (unknown does not have a upper limit). */
export function clampWorkflowRunSettingsBound(value: number, ceiling: number | undefined): number {
  const floor = Math.max(1, Math.floor(value));
  return ceiling === undefined ? floor : Math.min(floor, ceiling);
}

/** Results of the text key: by run The last sentence ( completed I will not go here). */
export function workflowRunSettingsConsequenceId(status: WorkflowRunState["status"]): string {
  switch (status) {
    case "pending":
      return "chat.toolCall.workflow.run.settings.consequence.pending";
    case "stopped":
      return "chat.toolCall.workflow.run.settings.consequence.stopped";
    case "errored":
      return "chat.toolCall.workflow.run.settings.consequence.errored";
    default:
      return "chat.toolCall.workflow.run.settings.consequence.running";
  }
}

/** and Stop / Resume Absence of the same ability fault (The network is V4CapabilityUnsupportedError of reasonCode). */
const CAPABILITY_UNSUPPORTED_FAULT = "fault.command.capabilityUnsupported";
const KNOWN_REASONS: ReadonlySet<string> = new Set(
  workflowRunSettingsRejectionReasonSchema.options,
);

export interface WorkflowRunSettingsRejection {
  /** within the dictionary reason, or `unsupported`(Absence of Capacity/ `generic`(Out of the word, the text code). */
  reason: string;
  /** The original reasonCode (The absence is ack.status). */
  code: string;
  /** ACK You can read the details ( compile_failed with a diagnosis, start_failed The reason). */
  message?: string;
}

/** accepted / noop Not to refuse → undefined; The rest is fault Preview the counter-check word. */
export function describeWorkflowRunSettingsRejection(
  ack: Pick<CommandAck, "status" | "reasonCode" | "message">,
): WorkflowRunSettingsRejection | undefined {
  if (ack.status === "accepted" || ack.status === "noop") return undefined;
  const code = ack.reasonCode ?? ack.status;
  let reason = "generic";
  if (ack.reasonCode === CAPABILITY_UNSUPPORTED_FAULT) reason = "unsupported";
  else if (ack.reasonCode?.startsWith(WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX)) {
    const suffix = ack.reasonCode.slice(WORKFLOW_RUN_SETTINGS_REJECTED_FAULT_PREFIX.length);
    if (KNOWN_REASONS.has(suffix)) reason = suffix;
  }
  return { reason, code, ...(ack.message ? { message: ack.message } : {}) };
}

/** The document key: `chat.toolCall.workflow.run.settings.rejection.<reason>`. */
export function workflowRunSettingsRejectionMessageId(
  rejection: WorkflowRunSettingsRejection,
): string {
  return `chat.toolCall.workflow.run.settings.rejection.${rejection.reason}`;
}

/**
 * Detail message for settings rejection:
 * `start_failed` includes the message directly in the template parameter, so omit it here to avoid duplication.
 * Other rejection reasons (such as `compile_failed`) return the message as supplementary detail.
 */
export function workflowRunSettingsRejectionDetail(
  rejection: WorkflowRunSettingsRejection,
): string | undefined {
  return rejection.reason === "start_failed" ? undefined : rejection.message;
}
