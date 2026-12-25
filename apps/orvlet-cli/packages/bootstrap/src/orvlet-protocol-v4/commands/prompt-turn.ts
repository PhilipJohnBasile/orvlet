import { assertExternalAgentOptionsReady } from "./external-agent-options-ready.js";
import type { GitWorktreeReadiness } from "@orvlet/shared";
// Originally the prompt turn operator.
//
// Core admission is only responsible for receiving input and creating a session-scoped reservation; this document is no longer available
// activeAbortController, without waiting for projection commit. This way TurnStarted is voluntarily emitted after Core
// starting/active states will still block a second start of the same session.
import { type TurnBackgroundAttribution, type TurnInputIntentMetadata } from "@orvlet/contracts";
import type { TurnAttachment } from "@orvlet/core";
import type { SendInputOptions, SendInputResult } from "../../app/types.js";
import { runWithSessionResidencyFinalization } from "../../orvlet-protocol/session-residency.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "./types.js";

interface StartPromptTurnParamsBase {
  content: string;
  freshProviderSession?: true;
  scheduledOperation?: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation;
  /** Recheck immutable design context after asynchronous readiness, immediately before Core input. */
  validateBeforeInput?: () => Promise<void>;
  /** Synchronous owner fence after final app preparation, immediately before Core admission. */
  assertBeforeAdmission?: () => void;
  /** v4 key point: inputId=queryId=commandId (the authoritative data source is CommandId on the account). */
  inputId: string;
  inputPresentation?: SendInputOptions["inputPresentation"];
  /** Command appendix: AttachmentRef has been surfaced by the handler layer as core TurnAttachment. */
  attachments?: TurnAttachment[];
  browserAmbientContext?: SendInputOptions["browserAmbientContext"];
  intent?: TurnInputIntentMetadata;
  /** Standard Selection: single execution limit; no rewriting of Session Selection. */
  modelExecution?: SendInputOptions["modelExecution"];
  sharedContextRefs?: SendInputOptions["sharedContextRefs"];
  toolDisallowlist?: readonly string[];
  /** sendQueuedNow has already held the Core promotion lease, so this admission request only occupies the vacant slot. */
  requireIdle?: boolean;
  /** Caller-supplied JSON Schema requiring `submit_output` on this turn (specs/typed-turn-outputs.md). */
  outputSchema?: Record<string, unknown>;
  /** Explicit turn origin for structural capability attenuation (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
}

type StartPromptTurnParams = StartPromptTurnParamsBase & TurnBackgroundAttribution;

interface PromptTurnStartResult {
  /** Core admission is done; it does not wait for TurnStarted or projection commit. */
  turnStarted: Promise<void>;
  /** Core's actual completion promise, only used for lifecycle cleanup, not for the ACK boundary. */
  completion?: Promise<unknown>;
  admission: SendInputResult;
  /** Compatible with the old calling party; initial ACK no longer depends on messageId. */
  messageId?: string;
}

export class V4PromptRejectedError extends Error {
  readonly turnStartUncertain = false;

  constructor(
    readonly reasonCode: "restoreWarning" | "activePrompt",
    message: string,
  ) {
    super(message);
    this.name = "V4PromptRejectedError";
  }
}

export class V4WorkspaceSetupNotReadyError extends Error {
  readonly reasonCode = "guard.worktreeSetupNotReady";
  readonly turnStartUncertain = false;
  constructor(readonly readiness?: GitWorktreeReadiness, message?: string) {
    super(message ?? (readiness ? `Worktree setup is ${readiness.phase}. Submitted input remains in the task queue.` : "Worktree setup could not be verified. Submitted input remains in the task queue."));
  }
}

/**
 * The entry point only performs model/persistence pre-verification and then calls app -> Core admission. When Core returns started,
 * the lifecycle awaits completion, cleans up the turn state and broadcasts; RPC returns the admission receipt immediately.
 */
export async function startPromptTurn(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: StartPromptTurnParams,
): Promise<PromptTurnStartResult> {
  assertExternalAgentOptionsReady(record.app);
  // CommandInbox/session_input admission precedes this read. The existing durable queue is the
  // only input owner; drafts never reach this boundary and no model check happens while held.
  let setup: GitWorktreeReadiness | null | undefined;
  let readinessUnavailable = false;
  try { setup = await host.getWorkspaceSetupReadiness?.(record); }
  catch { readinessUnavailable = true; }
  if (readinessUnavailable || (setup && setup.phase !== "ready")) {
    // The existing queue cannot preserve execution-specific model context. Keep Core's refusal
    // instead of later promoting this input with a different provider or the session model.
    if (params.modelExecution || params.freshProviderSession || params.scheduledOperation) {
      throw new V4WorkspaceSetupNotReadyError(setup ?? undefined, "Worktree setup is not ready. This execution-specific model input was not started; submit it again after setup is ready.");
    }
    if (params.requireIdle || !record.app.enqueueDeferredInput || !params.intent) {
      host.watchWorkspaceSetup?.(record);
      throw new V4WorkspaceSetupNotReadyError(setup ?? undefined);
    }
    const queued = await record.app.enqueueDeferredInput(params.content, {
      inputId: params.inputId,
      queryId: params.inputId as SendInputOptions["queryId"],
      intent: params.intent,
      commandKind: "sendText",
      delivery: "queue",
      // Persisted with the admitted input so a resumed runtime restores it instead of discarding it.
      holdReason: "worktreeSetup",
      ...(params.attachments ? { attachments: params.attachments } : {}),
      ...(params.toolDisallowlist ? { toolDisallowlist: params.toolDisallowlist } : {}),
    });
    if (queued.kind !== "queued") throw new V4WorkspaceSetupNotReadyError(setup ?? undefined);
    host.watchWorkspaceSetup?.(record);
    return { admission: queued, turnStarted: Promise.resolve() };
  }
  // An external agent brings its own model (specs/external-agents.md): Orvlet's model readiness and
  // restore warnings about a model do not apply to it.
  const usesExecutionSelection =
    params.modelExecution?.selectionScope === "execution" || record.app.externalAgent !== undefined;
  if (!usesExecutionSelection && record.restoreWarning) {
    // After an app cold reboot, recovery may run against the provider registry push
    // Before that, on creation, mark an unresolvable model with a warning; when the registry arrives later at runtime
    // It was already available, but no one came back for this single sign — delivery is permanently rejected (users can only manually switch the model)
    // Opening the lock) before the host’s ability is reviewed: already available targets are removed from the end of the warning, then still
    // ensureModelReady Test the current option; you can’t change the model or empty the permanent option here.
    // No available models/The host does not support → to maintain rejection.
    if (host.hasUsableRuntimeModelTarget?.(record) === true) {
      host.logger?.info?.("v4 restoreWarning cleared by model catalog recovery", {
        sessionId: record.app.sessionId,
        warningType: record.restoreWarning.type,
      });
      record.restoreWarning = undefined;
    }
  }
  if (!usesExecutionSelection && record.restoreWarning) {
    throw new V4PromptRejectedError("restoreWarning", record.restoreWarning.message);
  }
  if (!usesExecutionSelection) {
    await host.ensureModelReady?.(record);
  }
  if (params.validateBeforeInput) await params.validateBeforeInput();
  if (record.persistence === "deferred") record.persistence = "immediate";

  const previousAutomationId = record.activeAutomationId;
  const activeAutomationId = resolveTurnAutomationId(params);
  const turnToolDisallowlist = buildTurnToolDisallowlist(params, activeAutomationId);
  if (activeAutomationId) record.activeAutomationId = activeAutomationId;

  let admission: SendInputResult;
  try {
    admission = await record.app.sendInput(
      {
        text: params.content,
        ...(params.attachments ? { attachments: params.attachments } : {}),
      },
      {
        // Bootstrap controller Once used to be Core busy The truth, and by projection watchdog
        // Clean it; now Core admission owned by themselves reservation, Stop Also directed Core execution.
        delivery: "start_turn",
        ...(params.scheduledOperation ? { requireIdle: true, verbatim: true, persistAdmission: async () => {
          if (!host.persistScheduledAdmission) throw new Error("The session owner cannot persist scheduled admission.");
          await host.persistScheduledAdmission(params.scheduledOperation!);
        } } : {}),
        ...(params.freshProviderSession ? { freshProviderSession: true, requireIdle: true, verbatim: true } : {}),
        ...(params.intent?.requestedDelivery === "guide"
          ? { queueDelivery: "guide" as const }
          : {}),
        ...(params.browserAmbientContext
          ? { browserAmbientContext: params.browserAmbientContext }
          : {}),
        inputId: params.inputId,
        ...(params.inputPresentation ? { inputPresentation: params.inputPresentation } : {}),
        ...turnBackgroundAttributionOf({
          automationId: activeAutomationId,
          // After the analysis id: resume The only part inputId The front line should also enter core loop state.
        }),
        intent: params.intent,
        ...(params.modelExecution ? { modelExecution: params.modelExecution } : {}),
        ...(params.sharedContextRefs ? { sharedContextRefs: params.sharedContextRefs } : {}),
        ...(turnToolDisallowlist ? { toolDisallowlist: turnToolDisallowlist } : {}),
        ...(params.requireIdle ? { requireIdle: true } : {}),
        ...(params.assertBeforeAdmission ? { assertBeforeAdmission: params.assertBeforeAdmission } : {}),
        ...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
        ...(params.turnOrigin ? { turnOrigin: params.turnOrigin } : {}),
        queryId: params.inputId as SendInputOptions["queryId"],
      },
    );
  } catch (error) {
    clearPromptRecordState(record, previousAutomationId);
    await host.afterLegacyStateMutation?.(record, "prompt_failed");
    throw error;
  }

  if (admission.kind === "rejected") {
    clearPromptRecordState(record, previousAutomationId);
    throw new V4PromptRejectedError(
      "activePrompt",
      `Core prompt admission rejected: ${admission.reason}`,
    );
  }

  if (admission.kind === "queued") {
    clearPromptRecordState(record, previousAutomationId);
    return { admission, turnStarted: Promise.resolve() };
  }

  const completion = runWithSessionResidencyFinalization(record, async () => {
    let mutationReason = "prompt_completed";
    try {
      await admission.completion;
    } catch (error) {
      mutationReason = "prompt_failed";
      host.logger?.warn?.("v4 background turn failed", {
        error: error instanceof Error ? error.message : String(error),
        inputId: params.inputId,
        sessionId: record.app.sessionId,
      });
    } finally {
      clearPromptRecordState(record, previousAutomationId);
      await host.afterLegacyStateMutation?.(record, mutationReason);
    }
  });
  void completion.catch(() => undefined);
  host.logger?.info?.("v4 prompt admitted", {
    attachmentCount: params.attachments?.length ?? 0,
    inputId: params.inputId,
    sessionId: record.app.sessionId,
    textLength: params.content.length,
  });
  return { admission, completion, turnStarted: Promise.resolve() };
}

function clearPromptRecordState(
  record: V4SessionRecordView,
  previousAutomationId: string | undefined,
): void {
  record.activeAutomationId = previousAutomationId;
}

function buildTurnToolDisallowlist(
  params: Pick<StartPromptTurnParams, "automationId" | "toolDisallowlist">,
  activeAutomationId = params.automationId,
): readonly string[] | undefined {
  const tools = new Set(params.toolDisallowlist ?? []);
  if (activeAutomationId) {
    // automation When the identity is disclosed, the following model step will be revealed again Cron Writing the tool.
    for (const toolName of AUTOMATION_MUTATION_TOOL_NAMES) tools.add(toolName);
  }
  return tools.size > 0 ? [...tools] : undefined;
}

export function resolveTurnAutomationId(
  params: Pick<StartPromptTurnParams, "automationId" | "inputId">,
): string | undefined {
  const explicit = params.automationId?.trim();
  if (explicit) return explicit;
  const inputId = params.inputId.trim();
  if (!inputId.startsWith(AUTOMATION_INPUT_ID_PREFIX)) return undefined;
  const separatorIndex = inputId.indexOf(":");
  const automationId = separatorIndex >= 0 ? inputId.slice(0, separatorIndex) : inputId;
  return automationId.length > AUTOMATION_INPUT_ID_PREFIX.length ? automationId : undefined;
}

export function turnBackgroundAttributionOf(params: {
  automationId?: string;
}): TurnBackgroundAttribution {
  return params.automationId ? { automationId: params.automationId } : {};
}

const AUTOMATION_INPUT_ID_PREFIX = "automation-";
const AUTOMATION_MUTATION_TOOL_NAMES = ["CronCreate", "CronUpdate", "CronDelete"] as const;
// and core turn-loop-state the same value — the rounds are hidden at the same time SendMessage / Workflow (both will be in this round
// modelExecution The outside reboot Agent).
