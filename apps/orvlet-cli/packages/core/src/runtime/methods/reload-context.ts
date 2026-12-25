// Re-reading of the context sources for `/reload` (specs/reload-command.md), through the same
// loaders the first turn uses (context.ts).

import type { ContextSourceSnapshot, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { startInstructionsLoadedHooks } from "./hooks-instructions.js";
import { collectExtensionContext } from "../../extensions/context.js";
import { loadProjectMemoryIndexContent, resolveContextSourceSnapshot } from "./context.js";
import { loadPinnedMemoryContent } from "../helpers/project-memory-context.js";
import { clearPromptSnapshot } from "../helpers/prompt-snapshot.js";

/** What `/reload` read again (specs/reload-command.md). */
export interface ContextReloadOutcome {
  instructionFiles: number;
  instructionsChanged: boolean;
  skillCount: number;
  skillsAdded: string[];
  skillsRemoved: string[];
  memoryIndexChanged: boolean;
  memoryEnabled: boolean;
  extensionContextChanged: boolean;
  failures: string[];
}

function instructionFileCount(snapshot: ContextSourceSnapshot | undefined): number {
  const instructions = snapshot?.userInstructions;
  if (!instructions) return 0;
  return instructions.sources?.length ?? 1;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Re-reads the task's instructions, skills, memory index and extension context through the same
 * loaders as the first turn (specs/reload-command.md). The task's working folders are unchanged;
 * a source that fails keeps its previous value. The next turn rebuilds the context prefix from
 * these fields.
 */
export async function reloadContextSources(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<ContextReloadOutcome> {
  const failures: string[] = [];
  const previousSnapshot = runtime.contextSourceSnapshot;
  const previousSkills = new Set((runtime.skillLoadOutcome?.skills ?? []).map((skill) => skill.name));
  const previousMemoryIndex = `${runtime.memoryIndexContent ?? ""}\u0000${runtime.memoryPinnedContent ?? ""}`;
  const previousExtensionContext = runtime.extensionContext;

  try {
    const snapshot = await resolveContextSourceSnapshot(runtime, runtime.workspaceRoot, traceContext);
    // The task keeps its workspace boundary and current folder; only the sources are replaced.
    runtime.contextSourceSnapshot = { ...snapshot, workingDirectory: runtime.workspaceRoot };
    startInstructionsLoadedHooks(runtime, snapshot.userInstructions, "reload", traceContext);
  } catch (error) {
    failures.push(`Instructions could not be read: ${errorText(error)}`);
  }

  const skills = runtime.skillPort
    ? await runtime.skillPort
        .discoverSkills({ workingDirectory: runtime.workspaceRoot, trace: traceContext })
        .catch((error: unknown) => {
          failures.push(`Skills could not be read: ${errorText(error)}`);
          return undefined;
        })
    : undefined;
  if (skills) runtime.skillLoadOutcome = skills;

  try {
    runtime.memoryRoot = await runtime.loadProjectMemoryRoot(traceContext);
    runtime.memoryIndexContent = await loadProjectMemoryIndexContent(runtime, runtime.memoryRoot);
    runtime.memoryPinnedContent = await loadPinnedMemoryContent(runtime, runtime.memoryRoot);
  } catch (error) {
    failures.push(`The memory index could not be read: ${errorText(error)}`);
  }

  try {
    runtime.extensionContext = await collectExtensionContext(runtime.extensionPort, {
      cwd: runtime.workspaceRoot,
      workspaceRoot: runtime.workspaceRoot,
      sessionId: String(runtime.sessionId),
    });
  } catch (error) {
    failures.push(`Extension context could not be read: ${errorText(error)}`);
  }

  // Explicit `/reload` invalidates any persisted prompt snapshot so the next turn rebuilds fresh
  // leading system prompt bytes and writes a `{ cleared: true }` tombstone for cold resume.
  await clearPromptSnapshot(runtime, traceContext);

  const currentSkills = new Set((runtime.skillLoadOutcome?.skills ?? []).map((skill) => skill.name));
  return {
    instructionFiles: instructionFileCount(runtime.contextSourceSnapshot),
    instructionsChanged:
      JSON.stringify(previousSnapshot?.userInstructions ?? null) !==
      JSON.stringify(runtime.contextSourceSnapshot?.userInstructions ?? null),
    skillCount: currentSkills.size,
    skillsAdded: [...currentSkills].filter((name) => !previousSkills.has(name)).sort(),
    skillsRemoved: [...previousSkills].filter((name) => !currentSkills.has(name)).sort(),
    memoryIndexChanged:
      previousMemoryIndex !== `${runtime.memoryIndexContent ?? ""}\u0000${runtime.memoryPinnedContent ?? ""}`,
    memoryEnabled: runtime.memoryRoot !== undefined,
    extensionContextChanged: previousExtensionContext !== runtime.extensionContext,
    failures,
  };
}
