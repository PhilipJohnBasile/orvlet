// Typed decisions through any configured provider (specs/typed-decisions.md): the runtime call and
// the `/decide` command. One model request without tools, built through `createRuntimeModel` so the
// privacy filter, the request admission gate and the retry budget apply as for any request of the
// task. The reply is checked exactly once; nothing is retried to make it fit.

import type { ModelSelection } from "@orvlet/contracts";
import {
  CoreErrorType,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  runWithContextAsync,
} from "../deps.js";
import type { SessionEvent, TraceContext, TurnId, TurnState } from "../deps.js";
import {
  appendTurnOutcomeEvent,
  createTurnFailureError,
  throwIfTurnAborted,
} from "../helpers/index.js";
import { resolveTurnAttachments } from "../helpers/attachments.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  DECIDE_USAGE,
  DECISION_MAX_OUTPUT_TOKENS,
  expandDecisionOptions,
  DECISION_QUERY_SOURCE,
  DecisionRequestError,
  buildDecisionMessages,
  decisionResponseSchema,
  formatDecisionResult,
  parseDecisionReply,
  validateDecisionRequest,
  decisionConfidence,
  type DecideCommand,
  type DecisionImage,
  type DecisionRequest,
  type DecisionResult,
} from "../../decision/decision.js";
import {
  CLASSIFY_USAGE,
  CONTENT_POLICY_MAX_BYTES,
  buildPolicyDecisionRequest,
  formatPolicyDecision,
  parseContentPolicy,
  policyDecisionRecord,
  type ContentPolicy,
  type PolicyContent,
  type PolicyDecisionRecord,
} from "../../decision/content-policy.js";
import { isAbsolute, relative, resolve } from "node:path";
import { createRuntimeModel } from "./runtime-model.js";
import { generateWorkspaceText } from "./workspace-generate-text.js";
import { recordTurnUsageFact } from "./usage-observability.js";

const DECISION_TIMEOUT_MS = 120_000;

/** The option set's problem (too few, too many, duplicates), or null. */
function commandProblem(command: Extract<DecideCommand, { question: string }>): string | null {
  try {
    expandDecisionOptions(command.options);
    return null;
  } catch (error) {
    return error instanceof DecisionRequestError ? error.message : null;
  }
}

function failed(code: Extract<DecisionResult, { status: "failed" }>["code"], message: string): DecisionResult {
  return { status: "failed", code, message };
}

/**
 * One decision with the given model (default: the task's current model). Never throws for a
 * request, model or reply failure; an abort by the caller propagates.
 */
export async function decide(
  this: AgentRuntimeInternal,
  request: DecisionRequest,
  options: { selection?: ModelSelection; abortSignal?: AbortSignal; traceContext?: TraceContext } = {},
): Promise<DecisionResult> {
  let values: unknown[];
  try {
    values = validateDecisionRequest(request);
  } catch (error) {
    if (error instanceof DecisionRequestError) return failed(error.code, error.message);
    throw error;
  }
  const selection = options.selection ?? this.getSessionModelSelection();
  if (!selection) return failed("no_model", "Select a model for this task first.");
  let model;
  try {
    model = createRuntimeModel(this, { selection });
  } catch (error) {
    return failed("no_model", error instanceof Error ? error.message : String(error));
  }
  const modelRef = { providerId: String(model.providerId), modelId: String(model.modelId) };
  if ((request.images?.length ?? 0) > 0 && !model.properties.inputFormat.supportsImage) {
    return failed(
      "images_not_supported",
      `${modelRef.providerId}/${modelRef.modelId} does not accept images. Choose a model that does, or decide without images.`,
    );
  }
  const constrained = model.properties.supportsJsonSchemaOutput === true;
  const abortSignal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, AbortSignal.timeout(DECISION_TIMEOUT_MS)])
    : AbortSignal.timeout(DECISION_TIMEOUT_MS);
  let text: string;
  let providerMetadata: Record<string, unknown> | undefined;
  try {
    const result = await generateWorkspaceText.call(
      this,
      {
        selection,
        messages: buildDecisionMessages(request, values),
        tools: [],
        querySource: DECISION_QUERY_SOURCE,
        maxOutputTokens: DECISION_MAX_OUTPUT_TOKENS,
        decisionTokenConfidence: true,
        ...(constrained ? { responseJsonSchema: decisionResponseSchema(values) } : {}),
      },
      { abortSignal, traceContext: options.traceContext ?? this.rootTraceContext },
    );
    text = result.text;
    providerMetadata = result.providerMetadata;
  } catch (error) {
    if (options.abortSignal?.aborted) throw error;
    return failed("model_error", error instanceof Error ? error.message : String(error));
  }
  const parsed = parseDecisionReply(text, values);
  if (!parsed.ok) return failed("invalid_reply", parsed.message);
  const confidence = decisionConfidence(providerMetadata);
  return {
    status: "decided",
    choice: values[parsed.index],
    index: parsed.index,
    model: modelRef,
    constrained,
    ...(confidence === undefined ? {} : { confidence }),
  };
}

/**
 * Classify content under a user-defined, versioned policy (specs/content-policy-classification.md):
 * one typed decision without tools, so it cannot grant tool permissions or change settings. Returns
 * the reviewable record; a policy, request, model or reply failure is a `failed` record, never a throw
 * (an abort by the caller propagates).
 */
export async function classifyWithPolicy(
  this: AgentRuntimeInternal,
  policy: ContentPolicy,
  content: PolicyContent,
  options: { selection?: ModelSelection; abortSignal?: AbortSignal; traceContext?: TraceContext } = {},
): Promise<PolicyDecisionRecord> {
  let request;
  try {
    request = buildPolicyDecisionRequest(policy, content);
  } catch (error) {
    if (!(error instanceof DecisionRequestError)) throw error;
    return policyDecisionRecord(policy, content, failed(error.code, error.message));
  }
  return policyDecisionRecord(policy, content, await decide.call(this, request, options));
}

/** Reads a policy file inside the task's project (relative paths are from the working folder). */
export async function readContentPolicyFile(
  runtime: AgentRuntimeInternal,
  policyPath: string,
  abortSignal?: AbortSignal,
): Promise<ContentPolicy> {
  const absolute = resolve(runtime.workingDirectory, policyPath);
  const inside = relative(resolve(runtime.workspaceRoot), absolute);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new DecisionRequestError("Content policy: the policy file must be inside this task's project.");
  }
  const fileSystem = runtime.fileSystemPort;
  if (!fileSystem) throw new DecisionRequestError("Content policy: this task cannot read files.");
  let text: string;
  try {
    text = (
      await fileSystem.readTextFile(
        { path: absolute, maxBytes: CONTENT_POLICY_MAX_BYTES + 1 },
        abortSignal ? { signal: abortSignal } : undefined,
      )
    ).content;
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    throw new DecisionRequestError(
      `Content policy: ${policyPath} could not be read (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  return parseContentPolicy(text);
}

/** The image attachments of a `/decide` message as decision images; other attachments are counted. */
async function decisionImagesFromAttachments(
  runtime: AgentRuntimeInternal,
  attachments: TurnState["attachments"],
  turnId: TurnId,
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<{ images: DecisionImage[]; ignored: number }> {
  if (!attachments || attachments.length === 0) return { images: [], ignored: 0 };
  const resolved = await resolveTurnAttachments(attachments, {
    ...(abortSignal ? { abortSignal } : {}),
    artifactStore: runtime.artifactStore,
    fileSystemPort: runtime.fileSystemPort,
    imageProcessorPort: runtime.imageProcessorPort,
    sessionId: runtime.sessionId,
    traceContext,
    turnId,
    workingDirectory: runtime.workingDirectory,
  });
  const images: DecisionImage[] = [];
  let ignored = 0;
  for (const attachment of resolved) {
    const block = attachment.contentBlock;
    if (block?.type === "image" && block.dataUrl.startsWith("data:")) {
      images.push({ mediaType: block.mediaType, dataUrl: block.dataUrl });
    } else {
      ignored += 1;
    }
  }
  return { images, ignored };
}

/** `/decide` as a local turn: no conversation history change, one notice row with the answer. */
export async function executeDecideCommand(
  this: AgentRuntimeInternal,
  input: string,
  command: DecideCommand,
  attachments: TurnState["attachments"],
  selection: ModelSelection | undefined,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
): Promise<TurnResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  const activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "rewind", false);

  return runWithContextAsync(turnTraceContext, async () => {
    await this.ensureSessionPersisted(input, turnTraceContext);
    const turnStartedEvent = this.createEvent(
      SessionEventType.TurnStarted,
      { turnNumber: this.turnNumber, input, inputId },
      turnTraceContext,
    );
    await this.appendEvent(turnStartedEvent, turnTraceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      let result: DecisionResult;
      let note = "";
      let decisionImageCount = 0;
      let decisionContextChars = 0;
      let policyRecord: PolicyDecisionRecord | undefined;
      if (this.config.subagentContext || this.config.workflowActor) {
        result = failed(
          "invalid_request",
          `${"classify" in command ? "/classify" : "/decide"} is not available in a subagent or workflow actor task.`,
        );
      } else if ("classify" in command) {
        try {
          const policy = await readContentPolicyFile(this, command.classify.policyPath, abortSignal);
          // Attached images are classified like /decide's (row 2427); text may accompany them.
          const attached = await decisionImagesFromAttachments(this, attachments, turnId, turnTraceContext, abortSignal);
          if (attached.images.length === 0 && !command.classify.text) throw new DecisionRequestError(`${CLASSIFY_USAGE} (${attachments?.length ?? 0} attachments, ${attached.ignored} not usable as images)`);
          policyRecord = await classifyWithPolicy.call(
            this,
            policy,
            attached.images.length > 0
              ? { kind: "image", images: attached.images, ...(command.classify.text ? { text: command.classify.text } : {}) }
              : { kind: "text", text: command.classify.text },
            { ...(selection ? { selection } : {}), ...(abortSignal ? { abortSignal } : {}), traceContext: turnTraceContext },
          );
          result =
            policyRecord.outcome === "failed"
              ? failed((policyRecord.failure?.code ?? "invalid_request") as never, policyRecord.failure?.message ?? "")
              : { status: "decided", choice: { label: policyRecord.label, confidence: policyRecord.confidence }, index: 0, model: policyRecord.model!, constrained: policyRecord.constrained === true };
        } catch (error) {
          if (!(error instanceof DecisionRequestError)) throw error;
          result = failed(error.code, error.message);
        }
      } else if ("error" in command) {
        result = failed("invalid_request", command.error);
      } else if (commandProblem(command)) {
        // A problem with the command itself ends with the usage line (specs/typed-decisions.md).
        result = failed("invalid_request", `${commandProblem(command)} ${DECIDE_USAGE}`);
      } else {
        const { images, ignored } = await decisionImagesFromAttachments(
          this,
          attachments,
          turnId,
          turnTraceContext,
          abortSignal,
        );
        decisionImageCount = images.length;
        decisionContextChars = command.context?.length ?? 0;
        if (ignored > 0) note = ` (${ignored} attachment${ignored === 1 ? " was" : "s were"} not an image and ${ignored === 1 ? "was" : "were"} ignored)`;
        result = await decide.call(
          this,
          { question: command.question, options: command.options, ...(command.context !== undefined ? { context: command.context } : {}), ...(images.length > 0 ? { images } : {}) },
          { ...(selection ? { selection } : {}), ...(abortSignal ? { abortSignal } : {}), traceContext: turnTraceContext },
        );
      }
      throwIfTurnAborted(abortSignal);
      const summary = policyRecord
        ? formatPolicyDecision(policyRecord)
        : "classify" in command
          ? `Classification failed: ${result.status === "failed" ? result.message : ""}`
          : `${formatDecisionResult(result, "error" in command ? undefined : command.question, { imageCount: decisionImageCount, contextChars: decisionContextChars })}${note}`;
      const reported = this.createEvent(
        SessionEventType.DecisionReported,
        {
          summary,
          status: result.status,
          ...(result.status === "decided"
            ? { choice: result.choice, index: result.index, model: result.model, constrained: result.constrained }
            : { code: result.code }),
          ...(policyRecord ? { policyDecision: policyRecord } : {}),
        },
        turnTraceContext,
      );
      await this.appendEvent(reported, turnTraceContext);
      events.push(reported);

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response: summary,
          tokenCount: 0,
          usage: turnUsage,
          toolCallCount: 0,
          duration: Date.now() - startedAt,
          resultType: "success",
          cacheStats: this.messageHistory.getCacheStats(),
          inputId,
        },
        turnTraceContext,
      );
      await this.appendEvent(completeEvent, turnTraceContext);
      events.push(completeEvent);
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        events,
        startedAt,
        status: "completed",
        traceContext: turnTraceContext,
        turnId,
      });
      this.turnNumber++;
      const projection = await this.rebuildProjection();
      return {
        response: summary,
        turnId,
        traceId: turnTraceContext.traceId,
        usage: turnUsage,
        events,
        projection,
      };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, "Decision failed");
      await appendTurnOutcomeEvent(this, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "decision",
        inputId,
        traceContext: turnTraceContext,
        fallbackMessage: "Decision failed",
        logEvent: "decision.failed",
        logLabel: "Decision",
      });
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        error: coreError,
        events,
        startedAt,
        status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
        traceContext: turnTraceContext,
        turnId,
      });
      throw coreError;
    }
  }).finally(() => {
    this.finishActiveTurn(activeTurn);
  });
}
