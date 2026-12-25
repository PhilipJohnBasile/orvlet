import {
  RUN_OUTPUT_MAX_PAYLOAD_BYTES,
  RUN_OUTPUT_MAX_SCHEMA_BYTES,
  RUN_OUTPUT_TOOL_NAME,
  buildOutputInstructions,
  checkOutput,
  isOutputControlCommand,
  outputInstructions,
  outputRequestProblem,
  outputSchemaProblem,
  outputValueExceedsCap,
  utf8ByteLength,
  validateTurnOutput,
  type JsonSchemaObject,
  type OutputCheckResult,
  type OutputValidationError,
} from "@orvlet/shared/run-output";
import type { TurnOutputSubmitPort } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import type { ActiveTurnOutputState } from "./types.js";
import { recordAiRunOutput } from "./methods/ai-runs.js";

export type { ActiveTurnOutputState };

export {
  RUN_OUTPUT_MAX_PAYLOAD_BYTES,
  RUN_OUTPUT_MAX_SCHEMA_BYTES,
  RUN_OUTPUT_TOOL_NAME,
  buildOutputInstructions,
  checkOutput,
  isOutputControlCommand,
  outputInstructions,
  outputRequestProblem,
  outputSchemaProblem,
  outputValueExceedsCap,
  utf8ByteLength,
  validateTurnOutput,
  type JsonSchemaObject,
  type OutputCheckResult,
  type OutputValidationError,
};

const NO_SCHEMA_MESSAGE =
  "This turn was not asked for a structured output. Reply in your message instead.";

export function beginActiveTurnOutput(
  runtime: AgentRuntimeInternal,
  turnId: string,
  schema: JsonSchemaObject,
): ActiveTurnOutputState {
  const state: ActiveTurnOutputState = {
    turnId,
    schema,
    hasOutput: false,
    output: undefined,
  };
  runtime.activeTurnOutput = state;
  return state;
}

export function clearActiveTurnOutput(runtime: AgentRuntimeInternal, turnId?: string): void {
  if (!runtime.activeTurnOutput) return;
  if (turnId !== undefined && runtime.activeTurnOutput.turnId !== turnId) return;
  runtime.activeTurnOutput = undefined;
}

export function getActiveTurnOutput(
  runtime: Pick<AgentRuntimeInternal, "activeTurnOutput">,
): ActiveTurnOutputState | undefined {
  return runtime.activeTurnOutput;
}

export function createRuntimeTurnOutputSubmitPort(
  runtime: AgentRuntimeInternal,
): TurnOutputSubmitPort {
  return {
    async submit(json: string, turnId?: string) {
      const active = runtime.activeTurnOutput;
      if (!active || (turnId !== undefined && active.turnId !== turnId)) {
        return { accepted: false, reason: NO_SCHEMA_MESSAGE };
      }
      const checked = checkOutput(active.schema, json);
      if (!checked.ok) {
        return { accepted: false, reason: checked.problem };
      }
      active.hasOutput = true;
      active.output = checked.value;
      await recordAiRunOutput(runtime, active.turnId, checked.value);
      return {
        accepted: true,
        runId: active.turnId,
        value: checked.value,
      };
    },
  };
}
