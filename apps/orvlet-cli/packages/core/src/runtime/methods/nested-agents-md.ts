// Nested AGENTS.md files (specs/project-knowledge.md, "Nested AGENTS.md files"): after a model
// step's successful file tool calls, the AGENTS.md of each folder between the repository root and a
// touched file that is not in context yet is attached once as a `nested_agents_md` reminder. The
// system prompt and the user-context prefix never change, so the prompt prefix stays byte-stable.

import { scanForPromptInjection } from "@orvlet/shared/config-inheritance";
import type { NestedInstructionFile } from "@orvlet/contracts";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import type { ToolExecutionResult } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { collectTouchedFilePaths } from "./inherited-scoped-rules.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { startInstructionsLoadedHooksForPaths } from "./hooks-instructions.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

export const NESTED_AGENTS_MD_SOURCE = "nested_agents_md";
const MARKER_PREFIX = "Instructions file: ";

function marker(filePath: string): string {
  return `${MARKER_PREFIX}${filePath}`;
}

/** Instruction files whose reminder is in `entries` (a reminder removed by compaction is not). */
export function presentNestedInstructionPaths(entries: readonly RuntimeMessageEntry[]): string[] {
  const paths: string[] = [];
  for (const entry of entries) {
    if (!("kind" in entry) || entry.kind !== "attachment") continue;
    if (entry.metadata?.source !== NESTED_AGENTS_MD_SOURCE) continue;
    const content = "content" in entry ? entry.content : "";
    for (const line of content.split("\n")) {
      if (line.startsWith(MARKER_PREFIX)) paths.push(line.slice(MARKER_PREFIX.length));
    }
  }
  return paths;
}

/** Reminder text for one nested file; a file that fails the injection scan is withheld. */
function renderNestedAgentsMdAttachment(file: NestedInstructionFile): { content: string; loaded: boolean } {
  const findings = scanForPromptInjection(file.content);
  if (findings.length > 0) {
    return { loaded: false, content: [
      `${file.filePath} was not loaded: it contains text that looks like a prompt injection (${findings
        .map((finding) => finding.label)
        .join("; ")}).`,
      marker(file.filePath),
    ].join("\n") };
  }
  return { loaded: true, content: [
    `Instructions from ${file.filePath} apply to files under ${file.directory}. Follow them while working there; where they conflict with outer instructions, these win for that folder.`,
    marker(file.filePath),
    "",
    file.content.trim(),
    ...(file.truncated ? ["", "[truncated]"] : []),
  ].join("\n") };
}

export function formatNestedAgentsMdAttachment(file: NestedInstructionFile): string {
  return renderNestedAgentsMdAttachment(file).content;
}

export function createNestedAgentsMdAttachment(file: NestedInstructionFile) {
  const rendered = renderNestedAgentsMdAttachment(file);
  const entry = systemReminderAttachmentEntry(NESTED_AGENTS_MD_SOURCE, rendered.content);
  entry.metadata.documentSources = [{ sourcePath: file.filePath, start: 0, length: entry.content.length, loaded: rendered.loaded }];
  return entry;
}

/** Instruction files the runtime already has: those loaded at start, or undefined when AGENTS.md is off. */
function loadedInstructionPaths(runtime: AgentRuntimeInternal): string[] | undefined {
  const subagent = runtime.config.subagentContext;
  if (subagent) {
    const instructions = subagent.userInstructions;
    if (!instructions) return undefined;
    return (instructions.sources ?? [instructions]).map((source) => source.filePath);
  }
  if (!runtime.config.userInstructions) return undefined;
  const instructions = runtime.contextSourceSnapshot?.userInstructions;
  if (!instructions) return [];
  return (instructions.sources ?? [instructions]).map((source) => source.filePath);
}

/**
 * Commits the nested AGENTS.md reminders for a model step's tool results. Runs after every tool
 * result of the step is committed, so tool results stay contiguous with the assistant's tool calls.
 * A lookup failure never fails the turn; it is logged and nothing is attached.
 */
export async function attachNestedAgentsMd(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  results: readonly ToolExecutionResult[],
  toolCallById: { get(toolCallId: string): { input?: unknown } | undefined },
): Promise<void> {
  const port = runtime.contextSourcePort;
  if (!port?.resolveNestedInstructionFiles) return;
  const startPaths = loadedInstructionPaths(runtime);
  if (!startPaths) return;
  const touchedPaths = collectTouchedFilePaths(
    results.map((result) => ({
      toolName: result.toolName,
      input: toolCallById.get(result.toolCallId)?.input,
      success: result.success,
    })),
    runtime.config.workingDirectory ?? process.cwd(),
  );
  if (touchedPaths.length === 0) return;
  const history = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  let files: NestedInstructionFile[];
  try {
    files = await port.resolveNestedInstructionFiles({
      touchedPaths,
      workspaceRoot: runtime.workspaceRoot,
      loadedPaths: [...startPaths, ...presentNestedInstructionPaths(history)],
      ...(runtime.config.userInstructions?.priorityFiles
        ? { priorityFiles: runtime.config.userInstructions.priorityFiles }
        : {}),
    });
  } catch (error) {
    runtime.logger?.warn("Nested AGENTS.md lookup failed", {
      event: "context.nested_agents_md.failed",
      module: "core.runtime",
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (files.length === 0) return;
  const contextWindow = state.model.properties.contextWindow;
  const isSmallWindow =
    contextWindow !== undefined &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    contextWindow <= 16_384;
  const boundedFiles = isSmallWindow
    ? files.map((file) =>
        file.content.length > 400
          ? {
              ...file,
              content: `${file.content.slice(0, 400).trimEnd()}\n\n[Truncated for small context window; use Read on ${file.filePath} if needed.]`,
              truncated: true,
            }
          : file,
      )
    : files;
  const attachments = boundedFiles.map(createNestedAgentsMdAttachment);
  commitTurnRequestEntries(runtime, state.turnRequestState, attachments);
  // InstructionsLoaded hooks for the files that were loaded (not those withheld by the injection scan).
  startInstructionsLoadedHooksForPaths(
    runtime,
    files.filter((_file, index) => attachments[index]?.metadata.documentSources?.[0]?.loaded === true).map((file) => file.filePath),
    "nested_traversal",
    runtime.rootTraceContext,
  );
}
