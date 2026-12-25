// Workspace validation of a memory before MemoryRetain saves it (specs/agent-memory.md, "Workspace
// validation before saving"): bounded read-only probes; a contradicted memory is refused with the reasons.

import type { MemoryToolOutput } from "@orvlet/contracts";

import { describeContradictions, validateMemoryAgainstWorkspace, type MemoryValidationResult } from "../../memory/workspace-probes.js";
import type { ToolExecutionContext } from "../types.js";

/** Undefined when the task has no workspace or file system to probe. */
export async function validateRetainAgainstWorkspace(
  context: ToolExecutionContext,
  texts: readonly string[],
): Promise<MemoryValidationResult | undefined> {
  if (!context.fileSystemPort || !context.workspaceRoot) return undefined;
  return validateMemoryAgainstWorkspace({
    fileSystem: context.fileSystemPort,
    workspaceRoot: context.workspaceRoot,
    texts,
    signal: context.abortSignal,
  });
}

export function contradictedRetainOutput(result: MemoryValidationResult): MemoryToolOutput {
  return {
    status: "failed",
    text: `Not saved: this memory contradicts the workspace.\n${describeContradictions(result)}\nCorrect the memory to match the workspace (or drop the stale claim) and save it again.`,
  };
}
