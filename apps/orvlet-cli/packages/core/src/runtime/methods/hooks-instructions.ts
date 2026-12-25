// InstructionsLoaded hooks (specs/hooks.md, "Runtime events"): an instruction file (AGENTS.md or a
// user instruction file) was loaded into the task. They only observe.
import { HookEventName, type ContextSourceSnapshot, type TraceContext } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { startRuntimeEventHook } from "./hooks-runtime-events.js";

export type InstructionsLoadReason = "session_start" | "nested_traversal" | "reload";

/** The files of the instruction sources, one hook run per file. */
export function startInstructionsLoadedHooks(
  runtime: AgentRuntimeInternal,
  instructions: ContextSourceSnapshot["userInstructions"] | undefined,
  loadReason: InstructionsLoadReason,
  traceContext: TraceContext,
): void {
  if (!instructions) return;
  const paths = (instructions.sources ?? [instructions]).map((source) => source.filePath);
  startInstructionsLoadedHooksForPaths(runtime, paths, loadReason, traceContext);
}

export function startInstructionsLoadedHooksForPaths(
  runtime: AgentRuntimeInternal,
  paths: readonly string[],
  loadReason: InstructionsLoadReason,
  traceContext: TraceContext,
): void {
  for (const filePath of new Set(paths)) {
    void startRuntimeEventHook(
      runtime,
      { hookEventName: HookEventName.InstructionsLoaded, filePath, loadReason },
      { matchValue: loadReason, traceContext },
    );
  }
}
