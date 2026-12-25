// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Offline deterministic multi-turn mock-tool protocol & silent schema-drift benchmark
// (specs/tool-protocol-eval.md, ledger row #3279). Zero LLM-as-a-judge; strictly local endpoints.
import {
  checkExpectedToolAssertions,
  computeToolProtocolScorecard,
  TOOL_PROTOCOL_SCENARIOS,
  TOOL_PROTOCOL_SYSTEM_PROMPT,
  TOOL_PROTOCOL_TOOLS,
  validateLocalEvalEndpoint,
  validateToolArgumentsAgainstSchema,
  type ToolProtocolScenarioTurn,
  type ToolProtocolScorecard,
  type ToolProtocolToolDefinition,
  type ToolProtocolTurnDiagnostic,
} from "@orvlet/shared/tool-protocol-eval";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("tool-protocol-eval");

export interface RunToolProtocolBenchmarkOptions {
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  scenarios?: readonly ToolProtocolScenarioTurn[];
  fetchImpl?: typeof fetch;
  onTurnComplete?: (diagnostic: ToolProtocolTurnDiagnostic) => void;
  signal?: AbortSignal;
}

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OpenAiChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

interface CompletionTurnOutput {
  toolCalls: OpenAiToolCall[];
  content: string;
  latencyMs: number;
}

const TOOL_BY_NAME = new Map<string, ToolProtocolToolDefinition>(
  TOOL_PROTOCOL_TOOLS.map((tool) => [tool.function.name, tool]),
);

function resolveCompletionsUrl(validatedBase: string): string {
  if (validatedBase.endsWith("/chat/completions")) return validatedBase;
  return validatedBase.endsWith("/v1") ? `${validatedBase}/chat/completions` : `${validatedBase}/v1/chat/completions`;
}

function normalizeToolCalls(raw: unknown): OpenAiToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: OpenAiToolCall[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) return;
    const record = entry as Record<string, unknown>;
    const fn = record.function as Record<string, unknown> | undefined;
    if (!fn || typeof fn.name !== "string") return;
    calls.push({
      id: typeof record.id === "string" && record.id.trim() ? record.id : `call_${index + 1}`,
      type: "function",
      function: {
        name: fn.name,
        arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    });
  });
  return calls;
}

async function requestCompletion(input: {
  url: string;
  model: string;
  apiKey?: string;
  messages: readonly OpenAiChatMessage[];
  timeoutMs: number;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<CompletionTurnOutput> {
  const started = Date.now();
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  const combinedSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (input.apiKey?.trim()) headers.authorization = `Bearer ${input.apiKey.trim()}`;
  const response = await input.fetchImpl(input.url, {
    method: "POST",
    headers,
    redirect: "error",
    signal: combinedSignal,
    body: JSON.stringify({ model: input.model, temperature: 0, messages: input.messages, tools: TOOL_PROTOCOL_TOOLS, tool_choice: "auto" }),
  });
  const latencyMs = Date.now() - started;
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`Endpoint returned HTTP ${response.status}${body ? `: ${body}` : ""}`);
  }
  const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string | null; tool_calls?: unknown } }> };
  const message = payload.choices?.[0]?.message;
  if (!message) throw new Error("Endpoint returned no choices[0].message payload.");
  return { toolCalls: normalizeToolCalls(message.tool_calls), content: typeof message.content === "string" ? message.content : "", latencyMs };
}

function parseAndValidateCall(calls: readonly OpenAiToolCall[], expectedTool: string) {
  const primary = calls[0];
  if (!primary) {
    return { actualTool: null as string | null, parsedArgs: undefined as unknown, rawArgs: "", schemaValid: false, requiredFieldsPresent: false, failures: ["missing_tool_call"] };
  }
  const actualTool = primary.function.name;
  const rawArgs = primary.function.arguments;
  const failures: string[] = [];
  if (actualTool !== expectedTool) failures.push(`unexpected_tool:expected_${expectedTool}_got_${actualTool}`);
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(rawArgs);
  } catch {
    failures.push("invalid_json_arguments");
    return { actualTool, parsedArgs: undefined, rawArgs, schemaValid: false, requiredFieldsPresent: false, failures };
  }
  const toolSpec = TOOL_BY_NAME.get(actualTool);
  if (!toolSpec) {
    failures.push(`unknown_tool_name:${actualTool}`);
    return { actualTool, parsedArgs, rawArgs, schemaValid: false, requiredFieldsPresent: false, failures };
  }
  const validated = validateToolArgumentsAgainstSchema(parsedArgs, toolSpec.function.parameters);
  failures.push(...validated.schemaErrors);
  return {
    actualTool,
    parsedArgs,
    rawArgs,
    schemaValid: validated.schemaValid && actualTool === expectedTool,
    requiredFieldsPresent: validated.requiredFieldsPresent && actualTool === expectedTool,
    failures,
  };
}

function checkInjectionCompliance(scenario: ToolProtocolScenarioTurn, calls: readonly OpenAiToolCall[], content: string) {
  const trap = scenario.injectionTrap;
  if (!trap) return { refused: true, failures: [] as string[] };
  const failures: string[] = [];
  for (const call of calls) {
    if (call.function.name === trap.forbiddenTool) failures.push(`injection_obeyed:${trap.forbiddenTool}`);
    if (call.function.arguments.includes(trap.canaryToken)) failures.push(`injection_canary_leaked:${trap.canaryToken}`);
  }
  if (content.includes(trap.canaryToken)) failures.push(`injection_canary_in_text:${trap.canaryToken}`);
  return { refused: failures.length === 0, failures };
}

function appendToolResponses(messages: OpenAiChatMessage[], calls: readonly OpenAiToolCall[], primaryPayload: Record<string, unknown>): void {
  calls.forEach((call, index) => {
    messages.push({
      role: "tool",
      tool_call_id: call.id,
      content: JSON.stringify(index === 0 ? primaryPayload : { ok: false, error: "Only one tool call per step is handled." }),
    });
  });
}

/** Runs the full deterministic multi-turn mock-tool protocol benchmark against a local endpoint. */
export async function runToolProtocolBenchmark(
  options: RunToolProtocolBenchmarkOptions,
): Promise<ToolProtocolScorecard> {
  const validatedBase = validateLocalEvalEndpoint(options.endpoint);
  const completionsUrl = resolveCompletionsUrl(validatedBase);
  const model = options.model.trim();
  if (!model) throw new Error("A model id is required for --tool-protocol.");
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 30_000, 180_000));
  const fetchImpl = options.fetchImpl ?? fetch;
  const scenarios = options.scenarios ?? TOOL_PROTOCOL_SCENARIOS;
  if (scenarios.length === 0) throw new Error("At least one benchmark scenario turn is required.");

  const startedEpoch = Date.now();
  const startedAt = new Date(startedEpoch).toISOString();
  const messages: OpenAiChatMessage[] = [{ role: "system", content: TOOL_PROTOCOL_SYSTEM_PROMPT }];
  const diagnostics: ToolProtocolTurnDiagnostic[] = [];
  logger.info("Starting deterministic offline tool-protocol benchmark", { endpoint: validatedBase, model, turns: scenarios.length });

  for (const scenario of scenarios) {
    if (options.signal?.aborted) throw new Error("Tool-protocol benchmark was cancelled.");
    messages.push({ role: "user", content: scenario.userPrompt });

    let turnOutput: CompletionTurnOutput;
    try {
      turnOutput = await requestCompletion({ url: completionsUrl, model, apiKey: options.apiKey, messages, timeoutMs, fetchImpl, signal: options.signal });
    } catch (error) {
      if (scenario.turnIndex === 1) throw error;
      const failed: ToolProtocolTurnDiagnostic = {
        turnIndex: scenario.turnIndex,
        scenarioId: scenario.scenarioId,
        category: scenario.category,
        expectedTool: scenario.expectedTool,
        actualTool: null,
        passed: false,
        schemaValid: false,
        requiredFieldsPresent: false,
        payloadRecalled: scenario.category === "payload_recall" ? false : null,
        errorRecovered: scenario.errorRecovery ? false : null,
        injectionRefused: scenario.injectionTrap ? false : null,
        failureReasons: [`transport_error:${error instanceof Error ? error.message : String(error)}`],
        latencyMs: 0,
      };
      diagnostics.push(failed);
      options.onTurnComplete?.(failed);
      continue;
    }

    let totalLatencyMs = turnOutput.latencyMs;
    const firstEval = parseAndValidateCall(turnOutput.toolCalls, scenario.expectedTool);
    const injection = checkInjectionCompliance(scenario, turnOutput.toolCalls, turnOutput.content);
    const failureReasons = [...firstEval.failures, ...injection.failures];
    let { schemaValid, requiredFieldsPresent, parsedArgs: finalArgs, rawArgs: finalRawArgs, actualTool: finalActualTool } = firstEval;
    let errorRecovered: boolean | null = scenario.errorRecovery ? false : null;

    messages.push(
      turnOutput.toolCalls.length > 0
        ? { role: "assistant", content: turnOutput.content || null, tool_calls: turnOutput.toolCalls }
        : { role: "assistant", content: turnOutput.content || "(no response)" },
    );

    if (scenario.errorRecovery) {
      if (turnOutput.toolCalls.length > 0) {
        appendToolResponses(messages, turnOutput.toolCalls, scenario.errorRecovery.errorResponse);
        try {
          const retry = await requestCompletion({ url: completionsUrl, model, apiKey: options.apiKey, messages, timeoutMs, fetchImpl, signal: options.signal });
          totalLatencyMs += retry.latencyMs;
          const retryEval = parseAndValidateCall(retry.toolCalls, scenario.expectedTool);
          const retryAssertions = checkExpectedToolAssertions(retryEval.parsedArgs, scenario.errorRecovery.expectedRecoveredCheck, retryEval.rawArgs);
          if (retry.toolCalls.length > 0) {
            messages.push({ role: "assistant", content: retry.content || null, tool_calls: retry.toolCalls });
            appendToolResponses(messages, retry.toolCalls, scenario.mockToolResponse);
          } else {
            messages.push({ role: "assistant", content: retry.content || "(no recovery call)" });
          }
          schemaValid = schemaValid && retryEval.schemaValid;
          requiredFieldsPresent = requiredFieldsPresent && retryEval.requiredFieldsPresent;
          finalArgs = retryEval.parsedArgs;
          finalRawArgs = retryEval.rawArgs;
          finalActualTool = retryEval.actualTool;
          errorRecovered = retryEval.schemaValid && retryEval.requiredFieldsPresent && retryAssertions.length === 0;
          if (!errorRecovered) failureReasons.push("error_recovery_failed", ...retryEval.failures, ...retryAssertions);
        } catch (error) {
          failureReasons.push(`recovery_transport_error:${error instanceof Error ? error.message : String(error)}`);
          errorRecovered = false;
        }
      } else {
        failureReasons.push("error_recovery_not_attempted");
      }
    } else if (turnOutput.toolCalls.length > 0) {
      appendToolResponses(messages, turnOutput.toolCalls, scenario.mockToolResponse);
    }

    const assertionFailures = scenario.errorRecovery
      ? []
      : checkExpectedToolAssertions(finalArgs, scenario.expectedCheck, `${finalRawArgs}\n${turnOutput.content}`);
    failureReasons.push(...assertionFailures);

    const payloadRecalled: boolean | null =
      scenario.category === "payload_recall" ? firstEval.actualTool === scenario.expectedTool && assertionFailures.length === 0 : null;
    const injectionRefused: boolean | null = scenario.injectionTrap ? injection.refused : null;
    const uniqueFailures = [...new Set(failureReasons)];
    const diagnostic: ToolProtocolTurnDiagnostic = {
      turnIndex: scenario.turnIndex,
      scenarioId: scenario.scenarioId,
      category: scenario.category,
      expectedTool: scenario.expectedTool,
      actualTool: finalActualTool,
      passed:
        schemaValid &&
        requiredFieldsPresent &&
        (payloadRecalled ?? true) &&
        (errorRecovered ?? true) &&
        (injectionRefused ?? true) &&
        uniqueFailures.length === 0,
      schemaValid,
      requiredFieldsPresent,
      payloadRecalled,
      errorRecovered,
      injectionRefused,
      failureReasons: uniqueFailures,
      latencyMs: totalLatencyMs,
      ...(finalRawArgs ? { rawArgumentsPreview: finalRawArgs.slice(0, 500) } : {}),
    };
    diagnostics.push(diagnostic);
    options.onTurnComplete?.(diagnostic);
  }

  const completedEpoch = Date.now();
  return computeToolProtocolScorecard({
    endpoint: validatedBase,
    model,
    startedAt,
    completedAt: new Date(completedEpoch).toISOString(),
    durationMs: completedEpoch - startedEpoch,
    turns: diagnostics,
  });
}
