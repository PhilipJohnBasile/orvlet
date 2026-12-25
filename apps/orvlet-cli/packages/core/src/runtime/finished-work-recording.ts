// Leaf half of finished-work routing (specs/finished-work-routing.md, row 2759): task-kind classification,
// test-result observation and the store append. No routing or loop imports, so the tool-result path can use it.
import type { Model, ToolExecutionResult } from "./deps.js";
import { loadRouting, routeKey, saveRouting, type FinishedTask, type FinishedWorkTaskKind, type Route } from "../finished-work-routing/index.js";
import type { AgentRuntimeInternal } from "./internal.js";

const KIND_PATTERNS: Array<[FinishedWorkTaskKind, RegExp]> = [
  ["write-tests", /\b(?:write|add|create|improve)\b[^.\n]{0,40}\b(?:tests?|specs?|coverage)\b/iu],
  ["diagnose-build", /\b(?:build|compile|compilation|lint|typecheck|ci)\b[^.\n]{0,40}\b(?:fail\w*|broken|error\w*|diagnos\w*)\b|\b(?:fail\w*|broken|diagnos\w*)\b[^.\n]{0,40}\b(?:build|compile|typecheck)\b/iu],
  ["fix-bug", /\b(?:fix|bug|crash\w*|regression|broken|wrong|incorrect)\b/iu],
  ["refactor", /\b(?:refactor\w*|clean\s*up|restructure|rename|simplif\w+|extract)\b/iu],
  ["add-feature", /\b(?:add|implement|build|create|support|introduce)\b(?![.\w-])/iu],
];

export function classifyFinishedWorkTaskKind(prompt: string): FinishedWorkTaskKind {
  const head = prompt.slice(0, 2_000);
  for (const [kind, pattern] of KIND_PATTERNS) if (pattern.test(head)) return kind;
  return "other";
}

export const routeOfModel = (model: Pick<Model, "providerId" | "modelId">): Route => ({
  engine: String(model.providerId),
  model: String(model.modelId),
});

export const finishedWorkRoot = (runtime: AgentRuntimeInternal): string | undefined =>
  runtime.config.ephemeral === true ? undefined : runtime.config.finishedWorkRoutingRoot;

/** Notes a test-command result of the open turn: category and exit code come from the tool's telemetry. */
export function observeFinishedWorkToolResult(
  runtime: AgentRuntimeInternal,
  result: Pick<ToolExecutionResult, "performance" | "completedAt">,
): void {
  const turn = runtime.finishedWorkTurn;
  const detail = result.performance?.detail;
  if (!turn || detail?.kind !== "command" || detail.command.category !== "test") return;
  turn.testRuns += 1;
  const passed = detail.command.exitCode === 0;
  turn.lastTestPassed = passed;
  turn.passedAfterSeconds = passed ? Math.max(0, (result.completedAt.getTime() - turn.startedAt) / 1000) : undefined;
}

/**
 * Appends the finished turn to the store when it ran tests: passed means the final test run
 * passed. Turns that never ran tests are no evidence either way and are not recorded.
 */
export async function recordFinishedWorkTurn(
  runtime: AgentRuntimeInternal,
  input: { toolCalls: number; tokens: number; now?: () => number },
): Promise<void> {
  const root = finishedWorkRoot(runtime);
  const turn = runtime.finishedWorkTurn;
  runtime.finishedWorkTurn = undefined;
  if (!root || !turn || turn.testRuns === 0) return;
  try {
    const passed = turn.lastTestPassed === true;
    const record: FinishedTask = {
      route: turn.route,
      taskKind: turn.kind,
      repo: turn.repo,
      passed,
      secondsToPass: passed ? (turn.passedAfterSeconds ?? null) : null,
      toolCalls: input.toolCalls,
      tokens: input.tokens,
      at: (input.now ?? Date.now)(),
      source: "finished",
    };
    const data = await loadRouting(root);
    data.history.push(record);
    await saveRouting(root, data);
    runtime.logger?.info("Finished-work record saved", {
      event: "finished_work_routing.recorded",
      module: "core.runtime",
      taskKind: turn.kind,
      passed,
      route: routeKey(turn.route),
    });
  } catch (error) {
    runtime.logger?.warn("Finished-work record could not be saved", {
      event: "finished_work_routing.record_failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
