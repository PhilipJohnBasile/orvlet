// Routines (specs/routines.md): save a task's browser and computer-use actions under a name, and
// replay them later. SaveRoutine reads the model-visible transcript (private `!!` turns are never
// recorded); RunRoutine (routine-run.ts) replays each step as an ordinary executor call, so every
// step is checked and approved again. A routine is data; it carries no approval.
import { access } from "node:fs/promises";
import type { SessionId } from "@orvlet/contracts";
import { readModelVisibleMessages } from "../../session-context/private-messages.js";
import { recordRoutine, type RoutineStep } from "./routine-recording.js";
import {
  describeRoutineStep,
  detailRoutineStep,
  ERROR,
  failure,
  normalizeRoutineName,
  ROUTINE_MAX_STEPS,
  ROUTINE_TOOL_COMMON,
  routinePaths,
  renderRoutineSkill,
  SAVE_ROUTINE_TOOL_NAME,
  stepLabel,
  writeAtomic,
  type RoutineFile,
  type RoutineStepDetail,
} from "./routine-files.js";
import type { ToolEntry, ToolExecutionContext, ToolHandlerFailure } from "../types.js";

export { collectRoutineSteps, isRoutineReplayableTool, recordRoutine, type RoutineStep } from "./routine-recording.js";
export {
  describeRoutineStep,
  detailRoutineStep,
  normalizeRoutineName,
  parseRoutineFile,
  renderRoutineSkill,
  routinePaths,
  ROUTINE_MAX_STEPS,
  RUN_ROUTINE_TOOL_NAME,
  SAVE_ROUTINE_TOOL_NAME,
  type RoutineFile,
  type RoutineStepDetail,
} from "./routine-files.js";
export { runRoutineToolEntry } from "./routine-run.js";

// ── SaveRoutine ──

interface SaveRoutineInput {
  name: string;
  description: string;
  steps?: number[];
  /** 1-based recorded step numbers whose typed value the user asked to keep. */
  keep_values?: number[];
  /** Filled by resolveInput: exactly what will be written, shown in the approval. */
  routine_steps?: RoutineStep[];
  step_details?: RoutineStepDetail[];
  /** A routine of this name exists and will be replaced. */
  overwrites?: boolean;
}

type SaveContext = Pick<ToolExecutionContext, "sessionStore" | "sessionId" | "runtimeScope"> & { workspaceRoot?: string };

/** Reads the transcript and picks the steps to save; the approval and the handler use the result. */
async function prepareSave(input: SaveRoutineInput, context: SaveContext) {
  if (context.runtimeScope === "subagent") return failure(ERROR.UNAVAILABLE, "Routines are saved from the main task, not a subagent.");
  const name = normalizeRoutineName(input.name);
  if (!name) return failure(ERROR.INVALID, "Give the routine a name made of letters, digits and dashes.");
  if (!context.sessionStore) return failure(ERROR.UNAVAILABLE, "The task transcript is not available here.");
  // Private `!!` shell turns are never recorded (specs/composer-context-references.md).
  const recording = recordRoutine(
    await readModelVisibleMessages(context.sessionStore, context.sessionId as SessionId),
    new Set((input.keep_values ?? []).filter((value) => Number.isInteger(value))),
  );
  const collected = recording.steps;
  if (collected.length === 0) return failure(ERROR.EMPTY, "This task has no browser or computer-use actions to save.");
  for (const index of input.keep_values ?? []) {
    if (!collected[index - 1]) return failure(ERROR.INVALID, `There is no step ${index} to keep; this task has ${collected.length}.`);
  }
  let chosen = collected.map((step, index) => ({ step, number: index + 1 }));
  if (input.steps && input.steps.length > 0) {
    const picked: typeof chosen = [];
    for (const index of input.steps) {
      const step = collected[index - 1];
      if (!Number.isInteger(index) || !step) return failure(ERROR.INVALID, `There is no step ${index}; this task has ${collected.length}.`);
      picked.push({ step, number: index });
    }
    chosen = picked;
  }
  if (chosen.length > ROUTINE_MAX_STEPS) {
    return failure(ERROR.INVALID, `The task has ${chosen.length} actions; a routine has at most ${ROUTINE_MAX_STEPS}. Choose steps with \`steps\`.`);
  }
  const kept = new Set(recording.kept);
  const refused = new Map(recording.refused.map((entry) => [entry.step, entry.reason]));
  const subset = Boolean(input.steps && input.steps.length > 0);
  const overwrites = context.workspaceRoot
    ? await access(routinePaths(context.workspaceRoot, name).routine).then(
        () => true,
        () => false,
      )
    : false;
  return {
    result: true as const,
    input: {
      name,
      description: (input.description ?? "").trim() || "Saved actions of a task.",
      ...(input.steps ? { steps: input.steps } : {}),
      ...(input.keep_values ? { keep_values: input.keep_values } : {}),
      overwrites,
      routine_steps: chosen.map((entry) => entry.step),
      step_details: chosen.map((entry, index) =>
        detailRoutineStep(entry.step, index + 1, {
          ...(subset ? { recordedStep: entry.number } : {}),
          kept: kept.has(entry.number),
          ...(refused.has(entry.number) ? { refused: refused.get(entry.number) } : {}),
        }),
      ),
    } satisfies SaveRoutineInput,
  };
}

async function saveRoutine(input: SaveRoutineInput, context: ToolExecutionContext): Promise<{ text: string; path: string; steps: number } | ToolHandlerFailure> {
  // Normally resolved before the approval; resolve here when called without it (tests, older callers).
  let resolved = input;
  if (!input.routine_steps) {
    const prepared = await prepareSave(input, { ...context, workspaceRoot: context.workspaceRoot });
    if (!("input" in prepared)) return prepared;
    resolved = prepared.input;
  }
  if (context.runtimeScope === "subagent") return failure(ERROR.UNAVAILABLE, "Routines are saved from the main task, not a subagent.");
  const name = normalizeRoutineName(resolved.name);
  const steps = resolved.routine_steps ?? [];
  if (!name || steps.length === 0) return failure(ERROR.INVALID, "Nothing to save.");
  const routine: RoutineFile = { version: 1, name, description: resolved.description, createdAt: new Date().toISOString(), steps };
  const paths = routinePaths(context.workspaceRoot, name);
  await writeAtomic(paths.routine, `${JSON.stringify(routine, null, 2)}\n`);
  await writeAtomic(paths.skill, renderRoutineSkill(routine));
  const details = resolved.step_details ?? steps.map((step, index) => detailRoutineStep(step, index + 1));
  const lines = steps.map((step, index) => {
    const detail = details[index]!;
    const note =
      detail.status === "kept"
        ? " — typed value kept at the user's request (saved in the project file)"
        : step.needsUserInput
          ? ` — saved without its value (${step.withheld}); the user does this step`
          : "";
    return `${stepLabel(detail)}. ${describeRoutineStep(step)}${note}`;
  });
  const withheld = steps.filter((step) => step.needsUserInput).length;
  const kept = details.filter((detail) => detail.status === "kept");
  const refused = details.filter((detail) => detail.status === "refused");
  return {
    text: [
      `${resolved.overwrites ? "Replaced" : "Saved"} routine "${name}" with ${steps.length} steps in .orvlet/routines/${name}.json and the skill .orvlet/skills/${name}/SKILL.md.`,
      "Routines are project files: they may be committed to the repository and shared.",
      withheld > 0
        ? `${withheld} ${withheld === 1 ? "step was" : "steps were"} saved without the typed text, key or code values; the user does ${withheld === 1 ? "it" : "them"} when the routine runs.`
        : "No step was saved without its value.",
      ...(kept.length > 0 ? [`Typed values kept at the user's request: ${kept.map(stepLabel).join(", ")}.`] : []),
      ...refused.map((detail) => `${stepLabel(detail)} was not kept: ${detail.reason}.`),
      ...lines,
    ].join("\n"),
    path: paths.routine,
    steps: steps.length,
  };
}

export const saveRoutineToolEntry: ToolEntry = {
  ...ROUTINE_TOOL_COMMON,
  capability: "Save the task's browser and computer-use actions as a replayable routine and skill",
  metadata: {
    name: SAVE_ROUTINE_TOOL_NAME,
    description:
      "Save the browser (node_repl js) and Computer Use actions this task performed successfully as a named routine in .orvlet/routines/<name>.json, plus a project skill .orvlet/skills/<name>/SKILL.md that replays it with RunRoutine. Reads (screenshots, app state, clipboard reads) are not saved. Typed text, typed keys and every literal (strings, numbers) of browser code are saved without their value (the user does those steps when it runs) unless the user asks to keep specific ones with `keep_values`; a value that may be a password or secret is never kept. Routines are project files that may be committed and shared. Use `steps` (1-based) to keep only some actions.",
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Routine name: letters, digits and dashes (for example check-order-status)." },
      keep_values: {
        type: "array",
        items: { type: "integer", minimum: 1 },
        description: "Only when the user asked for it: 1-based recorded step numbers (as in `steps`) whose typed text, key or browser code values to keep. The approval shows each kept value.",
      },
      description: { type: "string", description: "What the routine does, one sentence." },
      steps: {
        type: "array",
        items: { type: "integer", minimum: 1 },
        description: "Optional 1-based indexes of the recorded actions to keep, in order.",
      },
    },
    required: ["name", "description"],
    additionalProperties: true,
  },
  resolveInput: (input, context) =>
    prepareSave((input ?? {}) as SaveRoutineInput, {
      sessionStore: context.sessionStore,
      sessionId: (context.sessionId ?? "") as SessionId,
      runtimeScope: context.runtimeScope,
      ...(context.workspaceRoot ? { workspaceRoot: context.workspaceRoot } : {}),
    }),
  permission: {
    permission: "routine",
    reason: "Writes a routine and a skill into the project's .orvlet folder (project files that may be committed and shared)",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    // Every save is seen: the approval shows each step and every kept value before it is written.
    alwaysAsk: true,
    askOptions: { allowAlways: false },
    patternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  prepareApproval: () => ({ gate: "ask" }),
  timeout: { defaultMs: 30_000, maxMs: 30_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Saving the routine was cancelled" },
  handler: (input, context) => saveRoutine(input as SaveRoutineInput, context),
  formatModelContent: (output) => (output as { text: string }).text,
};
