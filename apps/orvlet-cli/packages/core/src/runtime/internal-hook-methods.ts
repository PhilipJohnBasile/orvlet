import type { HookRunResult, Model, TraceContext, TurnState } from "./deps.js";
import type { HookEventName } from "@orvlet/contracts";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import type {
  ModelSwitchAdmission,
  ModelSwitchHookInput,
} from "./runtime-method-types.js";

// from internal-methods.ts Remove and avoid the document
// 400 The border ( runtime-module-boundary the test), hooks A set of methods is made of a section, and it is made of documents separately.
export interface AgentRuntimeHookMethods {
  runSessionStartHooks(
    source: "startup" | "resume" | "clear" | "compact",
    traceContext: TraceContext,
    signal?: AbortSignal,
    model?: Pick<Model, "providerId" | "modelId">,
  ): Promise<HookRunResult>;
  runUserPromptSubmitHooks(
    prompt: string,
    attachments: TurnState["attachments"] | undefined,
    traceContext: TraceContext,
    signal?: AbortSignal,
    promptOrigin?: "user" | "external_content",
  ): Promise<HookRunResult>;
  runStopHooks(
    response: string,
    toolCallCount: number,
    traceContext: TraceContext,
    signal?: AbortSignal,
    stopHookActive?: boolean,
  ): Promise<HookRunResult>;
  injectHookAdditionalContextIntoMessageHistory(
    eventName: HookEventName,
    additionalContexts: readonly string[],
  ): RuntimeMessageEntry | undefined;
  shouldContinueAfterStopHooks(result: HookRunResult, continuationCount: number): boolean;
  runSubagentStopHooks(input: {
    agentId: string;
    agentType: string;
    subagentSessionId: string;
    outcome: "completed" | "failed" | "cancelled";
    response: string;
    traceContext: TraceContext;
  }): Promise<void>;
  runPreCompactHooks(input: {
    compactTrigger: string;
    customInstructions: string | undefined;
    traceContext: TraceContext;
    signal?: AbortSignal;
  }): Promise<void>;
  runPostCompactHooks(input: {
    compactTrigger: string;
    messagesAfter?: number;
    traceContext: TraceContext;
  }): Promise<void>;
  runSessionEndHooks(
    reason: "clear" | "logout" | "prompt_input_exit" | "other",
    traceContext?: TraceContext,
  ): Promise<void>;
  /** PreModelSwitch hooks (specs/hooks.md, "Model switches"). */
  admitSessionModelSwitch(input: ModelSwitchHookInput): Promise<ModelSwitchAdmission>;
  /** PostModelSwitch hooks; their context reaches the next model request. */
  completeSessionModelSwitch(input: ModelSwitchHookInput): Promise<void>;
}
