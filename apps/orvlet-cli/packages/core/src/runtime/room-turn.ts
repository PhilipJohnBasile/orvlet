// Runtime side of Rooms (specs/model-rooms.md): one participant turn. The runtime owns the model
// registry and the tool registry, so the turn runs here: the transcript is mapped and trimmed for
// this model (`buildRoomTurnMessages`), the reply is streamed, and — only when the room allows
// read-only tools — the allowlisted tools run through a tool executor in "Ask before changes" with a
// fresh permission service and a broker that asks the user in the room. No room state is kept.

import { realpath } from "node:fs/promises";
import type { Model, ModelUsage, TraceContext } from "@orvlet/contracts";
import {
  ROOM_MAX_REQUESTS_PER_TURN,
  ROOM_QUERY_SOURCE,
  ROOM_TOOL_PERMISSION_MODE,
  buildRoomTurnMessages,
  describeRoomToolCall,
  estimateRoomTokens,
  type RoomTurnPurpose,
  type RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import {
  PermissionService,
  createChildTraceContext,
  defaultPermissionConfig,
  runWithModelInvocationContext,
  traceContextToLogContext,
} from "./deps.js";
import type { PermissionBrokerPort } from "./deps.js";
import { modelRequestCostUsd } from "./helpers/model-request-cost.js";
import { createPolicyToolExecutor } from "./helpers/policy-tool-executor.js";
import { normalizeStreamError } from "./helpers/model-errors.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt, createReleaseEndpointLeaseAfterModelRequest } from "./methods/model-runtime-headers.js";
import { createRuntimeModel } from "./methods/runtime-model.js";
import { getSessionShellSelectionFromConfig } from "./methods/session-shell-environment.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { runRoomTurnLoop, selectRoomTools, type RoomStreamResult } from "../rooms/room-turn-loop.js";
import type { RoomTurnRequest, RoomTurnProgressEvent, RoomTurnOptions } from "./runtime-method-types.js";
export type { RoomTurnRequest, RoomTurnProgressEvent, RoomTurnOptions } from "./runtime-method-types.js";

const OUTPUT_TOKENS: Record<RoomTurnPurpose, number> = { turn: 2_048, moderate: 512, judge: 2_048, summary: 1_024, live: 768 };
const REASONING_OUTPUT_TOKENS = 8_192;
const NO_REASONING = new Set(["off", "none", "minimal", "nothink"]);

/** Output budget of one room request (specs/model-rooms.md): small, larger when reasoning is on. */
export function roomOutputBudget(model: Pick<Model, "optionSpecs" | "options">, purpose: RoomTurnPurpose, reasoningLevel?: string): number {
  const wanted = reasoningLevel && !NO_REASONING.has(reasoningLevel) ? REASONING_OUTPUT_TOKENS : OUTPUT_TOKENS[purpose];
  const max = model.optionSpecs.maxOutputTokens.max;
  return Math.max(1, Math.min(wanted, max, model.options.maxOutputTokens ?? Number.POSITIVE_INFINITY));
}

async function streamOnce(
  runtime: AgentRuntimeInternal,
  model: Model,
  request: Parameters<Parameters<typeof runRoomTurnLoop>[0]["stream"]>[0] & { maxOutputTokens: number },
  onDelta: (text: string) => void,
  traceContext: TraceContext,
): Promise<RoomStreamResult> {
  const modelTraceContext = createChildTraceContext(traceContext, {
    attributes: { model: `${model.providerId}/${model.modelId}`, querySource: ROOM_QUERY_SOURCE },
  });
  let text = "";
  const toolCalls: RoomStreamResult["toolCalls"][number][] = [];
  let usage: ModelUsage | undefined;
  await runWithModelInvocationContext(
    {
      metadata: traceContextToLogContext(modelTraceContext),
      modelRequestSessionType: "other",
      modelCall: { operation: "workspace_generate_text" },
      statusSink: runtime.createModelStatusSink(modelTraceContext, []),
      traceContext: modelTraceContext,
      refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(runtime, {
        abortSignal: request.abortSignal,
        model,
        traceContext: modelTraceContext,
      }),
      releaseEndpointLease: createReleaseEndpointLeaseAfterModelRequest(runtime, { traceContext: modelTraceContext }),
    },
    async () => {
      for await (const event of model.streamText({
        messages: request.messages,
        ...(request.tools.length ? { tools: request.tools } : {}),
        abortSignal: request.abortSignal,
        options: { maxOutputTokens: request.maxOutputTokens },
      })) {
        if (event.type === "text_delta") {
          text += event.text;
          onDelta(event.text);
        } else if (event.type === "tool_call") {
          toolCalls.push(event.toolCall);
        } else if (event.type === "finish") {
          usage = event.usage;
        } else if (event.type === "error") {
          throw normalizeStreamError(event.error);
        }
      }
    },
  );
  return { text, toolCalls, ...(usage ? { usage } : {}) };
}

export function createRoomApprovalBroker(options: RoomTurnOptions, speakerName: string): PermissionBrokerPort {
  let counter = 0;
  return {
    async requestPermission(request) {
      counter += 1;
      const prompt = describeRoomToolCall(speakerName, request.toolName, request.input);
      const decision = await options.requestApproval({
        requestId: `perm-${counter}`,
        toolName: request.toolName,
        title: prompt.title,
        ...(prompt.subject ? { subject: prompt.subject } : {}),
      });
      return decision === "allow"
        ? { decision: "allow" }
        : { decision: "deny", reason: "The user declined this tool call." };
    },
  };
}

export async function runRoomTurn(
  this: AgentRuntimeInternal,
  request: RoomTurnRequest,
  options: RoomTurnOptions,
): Promise<RoomTurnResult> {
  const selection = (options.normalizeSelection ?? ((value) => value))(request.selection);
  const model = createRuntimeModel(this, { selection });
  const traceContext = options.traceContext ?? this.rootTraceContext;
  const maxOutputTokens = roomOutputBudget(model, request.purpose, selection.options?.reasoningLevel);
  const workspaceRoot = this.workspaceRoot;
  const speakerName = request.room.participants.find((participant) => participant.id === request.participantId)?.name ?? "A participant";
  const toolsOn = (request.purpose === "turn" || request.purpose === "live") && request.tools.mode === "read-only";
  const offered = toolsOn ? selectRoomTools(this.getTools(model)) : [];
  const promptProfile = model.promptProfile ?? "full";
  const built = buildRoomTurnMessages(
    { ...request, workspace: { workspacePath: workspaceRoot, workspaceKey: workspaceRoot }, operationId: "room" },
    {
      contextWindow: model.properties.contextWindow,
      maxOutputTokens,
      promptProfile,
      toolSchemaTokens: offered.length ? estimateRoomTokens(JSON.stringify(offered)) : 0,
    },
  );
  let approvalCounter = 0;
  const askUser = async (call: { name: string; input: unknown }) => {
    approvalCounter += 1;
    const prompt = describeRoomToolCall(speakerName, call.name, call.input);
    return await options.requestApproval({
      requestId: `ask-${approvalCounter}`,
      toolName: call.name,
      title: prompt.title,
      ...(prompt.subject ? { subject: prompt.subject } : {}),
    });
  };
  const executor = toolsOn
    ? createPolicyToolExecutor(this, {
        artifactStore: this.artifactStore,
        emitEvent: async () => {},
        executionPort: this.executionPort,
        fileSystemPort: this.fileSystemPort,
        getBashShellSelection: () => getSessionShellSelectionFromConfig(this.config),
        // The cap: "Ask before changes". A room never runs in Edit automatically or Full access.
        getMode: () => ROOM_TOOL_PERMISSION_MODE,
        getWorkingDirectory: () => workspaceRoot,
        getWorkspaceRoot: () => workspaceRoot,
        imageProcessorPort: this.imageProcessorPort,
        pdfDocumentPort: this.pdfDocumentPort,
        maxConcurrency: 1,
        model,
        permissionBroker: createRoomApprovalBroker(options, speakerName),
        permissionService: new PermissionService(defaultPermissionConfig),
        readFileState: new Map(),
        registry: this.registry,
        runtimeScope: "main",
        sessionId: this.sessionId,
        sessionStore: this.sessionStore,
        skillPort: this.skillPort,
        markUntrustedWebContent: true,
        traceContext,
      })
    : undefined;
  const loop = await runRoomTurnLoop({
    stream: (streamRequest, onDelta) => streamOnce(this, model, { ...streamRequest, maxOutputTokens }, onDelta, traceContext),
    executeTool: async (call, { abortSignal }) => {
      if (!executor) throw new Error("Tools are off in this room.");
      return await executor.execute(call, { signal: abortSignal, traceContext });
    },
    askUser,
    askEveryUse: request.tools.askEveryUse,
    offered,
    workspaceRoot,
    realpath: (path) => realpath(path),
    messages: built.messages,
    maxRequests: ROOM_MAX_REQUESTS_PER_TURN,
    abortSignal: options.signal,
    onDelta: (text) => options.onProgress({ kind: "delta", text }),
    onTool: (activity) => options.onProgress({ kind: "tool", ...activity }),
  });
  let costUsd: number | undefined;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const entry of loop.usages) {
    const input = Math.max(0, entry.inputTokens ?? 0);
    const output = Math.max(0, entry.outputTokens ?? 0);
    usage.inputTokens += input;
    usage.outputTokens += output;
    usage.totalTokens += entry.totalTokens ?? input + output;
    const cost = modelRequestCostUsd(model, entry);
    if (cost !== undefined) costUsd = (costUsd ?? 0) + cost;
  }
  this.logger?.info("Room turn finished", {
    event: "model_room.turn_completed",
    purpose: request.purpose,
    requestCount: loop.requestCount,
    toolCallCount: loop.toolCallCount,
    omittedMessages: built.omittedMessages,
  });
  return {
    text: loop.text,
    finishReason: "stop",
    usage,
    ...(costUsd === undefined ? {} : { costUsd }),
    context: {
      shownMessages: built.shownMessages,
      omittedMessages: built.omittedMessages,
      promptProfile: built.promptProfile,
      ...(model.properties.contextWindow ? { contextWindow: model.properties.contextWindow } : {}),
    },
    requestCount: loop.requestCount,
    toolCallCount: loop.toolCallCount,
  };
}
