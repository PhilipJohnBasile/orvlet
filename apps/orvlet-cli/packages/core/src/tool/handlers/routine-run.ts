// RunRoutine (specs/routines.md): replays a saved routine; each step is an ordinary executor call
// (`context.nestedToolCalls`, selection "routine"), so every step is checked and approved again.
import { readFile } from "node:fs/promises";
import { BROWSER_TOOLS, type RoutineStep } from "./routine-recording.js";
import {
  describeRoutineStep,
  detailRoutineStep,
  ERROR,
  failure,
  normalizeRoutineName,
  parseRoutineFile,
  RESULT_TEXT_MAX_CHARS,
  ROUTINE_TOOL_COMMON,
  routinePaths,
  RUN_ROUTINE_TOOL_NAME,
  STEP_TEXT_MAX_CHARS,
  type RoutineStepDetail,
} from "./routine-files.js";
import type { ToolEntry, ToolExecutionContext } from "../types.js";

// ── RunRoutine ──

interface RunRoutineInput {
  name: string;
  /** 1-based step to start at (after the user did a step that needs them). */
  from_step?: number;
  /** Filled by resolveInput from the routine file, so the approval shows the steps that run. */
  steps?: RoutineStep[];
  /** Every step in full (tool, complete code, typed text), shown in the approval. */
  step_details?: RoutineStepDetail[];
}

async function resolveRunRoutineInput(input: unknown, workspaceRoot: string | undefined) {
  const record = (input ?? {}) as Partial<RunRoutineInput>;
  const name = normalizeRoutineName(record.name);
  if (!name) return failure(ERROR.INVALID, "Name the routine to run.");
  if (!workspaceRoot) return failure(ERROR.UNAVAILABLE, "Routines need a local project.");
  let text: string;
  try {
    text = await readFile(routinePaths(workspaceRoot, name).routine, "utf8");
  } catch {
    return failure(ERROR.NOT_FOUND, `There is no routine "${name}" in .orvlet/routines.`);
  }
  const routine = parseRoutineFile(text, name);
  if (typeof routine === "string") return failure(ERROR.INVALID, routine);
  const fromStep = record.from_step ?? 1;
  if (!Number.isInteger(fromStep) || fromStep < 1 || fromStep > routine.steps.length) {
    return failure(ERROR.INVALID, `from_step must be 1 to ${routine.steps.length}.`);
  }
  // Whatever the model passed as steps is replaced by the file's steps.
  const steps = routine.steps.slice(fromStep - 1);
  return {
    result: true as const,
    input: { name, from_step: fromStep, steps, step_details: steps.map((step, index) => detailRoutineStep(step, index + fromStep)) },
  };
}

function stepOutputText(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > STEP_TEXT_MAX_CHARS ? `${trimmed.slice(0, STEP_TEXT_MAX_CHARS)}…` : trimmed;
}

async function runRoutine(input: RunRoutineInput, context: ToolExecutionContext) {
  if (context.runtimeScope === "subagent") return failure(ERROR.UNAVAILABLE, "Routines run in the main task, not in a subagent.");
  const port = context.nestedToolCalls;
  if (!port) return failure(ERROR.UNAVAILABLE, "RunRoutine is not available in this session.");
  const steps = input.steps ?? [];
  if (steps.length === 0) return failure(ERROR.INVALID, "The routine has no steps.");
  const available = new Set(port.tools.map((tool) => tool.name));
  const lines: string[] = [];
  let budget = RESULT_TEXT_MAX_CHARS;
  const offset = (input.from_step ?? 1) - 1;
  const total = steps.length + offset;
  for (const [position, step] of steps.entries()) {
    const index = position + offset;
    const label = `${index + 1}. ${describeRoutineStep(step)}`;
    if (step.needsUserInput) {
      lines.push(`${label} — needs the user (${step.withheld ?? "saved without its value"})`);
      const next = index + 2 <= total ? ` After the user did it, continue with RunRoutine { name: "${input.name}", from_step: ${index + 2} }.` : "";
      return failure(
        ERROR.STEP_FAILED,
        [`The routine "${input.name}" stopped after ${index} of ${total} steps: step ${index + 1} (${step.withheld ?? "needs the user"}) must be done by the user.${next}`, ...lines].join("\n"),
      );
    }
    if (!available.has(step.tool)) {
      lines.push(`${label} — not available in this task (turn on Browser Use or Computer Use)`);
      return failure(ERROR.STEP_FAILED, [`The routine "${input.name}" stopped after ${index} of ${total} steps.`, ...lines].join("\n"));
    }
    if (context.abortSignal.aborted) return failure(ERROR.STEP_FAILED, `The routine "${input.name}" was stopped.`);
    const result = await port.call(step.tool, step.input, context.abortSignal);
    if (!result.ok) {
      lines.push(`${label} — failed: ${stepOutputText(result.text)}`);
      return failure(ERROR.STEP_FAILED, [`The routine "${input.name}" stopped after ${index} of ${total} steps.`, ...lines].join("\n"));
    }
    let line = `${label} — done`;
    if (BROWSER_TOOLS.has(step.tool) && result.text.trim() && budget > 0) {
      const output = stepOutputText(result.text).slice(0, budget);
      budget -= output.length;
      line += `\n   ${output.replace(/\n/gu, "\n   ")}`;
    }
    lines.push(line);
  }
  return { text: [`Ran routine "${input.name}": ${offset > 0 ? `steps ${offset + 1}–${total}` : `all ${total} steps`} done.`, ...lines].join("\n") };
}

export const runRoutineToolEntry: ToolEntry = {
  ...ROUTINE_TOOL_COMMON,
  capability: "Replay a saved routine of browser and computer-use actions, approving each step again",
  metadata: {
    name: RUN_ROUTINE_TOOL_NAME,
    description:
      "Replay a routine saved with SaveRoutine (.orvlet/routines/<name>.json): its browser and Computer Use steps run in order as ordinary tool calls, each checked and approved again. Stops at the first step that fails or is denied.",
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    invokesTools: true,
    nestedToolSelection: "routine",
    timeoutMs: 600_000,
    sideEffectScope: "system",
    riskLevel: "high",
    needsApproval: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "The routine's name." },
      from_step: { type: "integer", minimum: 1, description: "Start at this step (1-based), after the user did a step the routine stopped at." },
    },
    required: ["name"],
    additionalProperties: true,
  },
  resolveInput: (input, context) => resolveRunRoutineInput(input, context.workspaceRoot),
  // The user approves the whole replay every time, seeing the steps; each step asks again as usual.
  permission: {
    permission: "routine",
    reason: "Replays saved browser and computer-use actions",
    riskLevel: "high",
    sideEffectScope: "system",
    needsApproval: true,
    alwaysAsk: true,
    askOptions: { allowAlways: false },
    patternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  prepareApproval: () => ({ gate: "ask" }),
  timeout: { defaultMs: 600_000, maxMs: 600_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "The routine was stopped" },
  handler: (input, context) => runRoutine(input as RunRoutineInput, context),
  formatModelContent: (output) => (output as { text: string }).text,
};
