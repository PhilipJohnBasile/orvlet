import { selectActiveConversationBranch, type TraceContext } from "../deps.js";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import {
  buildMemoryExtractionPrompt,
  createMemoryExtractionScheduler,
} from "../../memory/extraction.js";
import { runMemoryAgentLoop } from "../../memory/memory-agent-loop.js";
import { scanMemoryManifest } from "../../memory/recall/index.js";
import { FileMemoryStore } from "../../memory/store.js";
import { lineHasExcludedPhrase, memoryHiddenBy, type MemoryExclusion } from "../../memory/exclusions.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  buildProjectMemoryAgentProviderMessages,
  captureProjectMemoryAgentContext,
  createProjectMemoryAgentToolExecutor,
  type ProjectMemoryAgentContext,
} from "./project-memory-agent.js";
import { touchIdleMemoryConsolidation } from "./project-memory-context.js";
import { resolveEnabledProjectMemoryRoot } from "./project-memory.js";

const EXTRACTION_MAX_TURNS = 5;
const EXTRACTION_DRAIN_TIMEOUT_MS = 60_000;

import type { ProjectMemoryExtractionScheduler, ProjectMemoryExtractionSnapshot } from "./project-memory-types.js";
export type { ProjectMemoryExtractionScheduler } from "./project-memory-types.js";

export function isProjectMemoryEnabled(this: AgentRuntimeInternal): boolean {
  return resolveEnabledProjectMemoryRoot(this.config, this.workspaceRoot) !== undefined;
}

export function scheduleProjectMemoryExtraction(
  runtime: AgentRuntimeInternal,
  input: { model: ProjectMemoryAgentContext["model"]; traceContext: TraceContext },
): void {
  if (runtime.shuttingDown) return;
  // Reason: headless only auto-closes extraction; it must return before reading the quick picture or accessing the file, to avoid background side effects.
  if (runtime.config.memory?.extractionEnabled === false) return;
  // A read-only profile writes nothing in the background, memory included (specs/dots.md).
  if (runtime.config.agentProfile?.readOnly === true) return;
  // A Bash cd only changes the implementation cwd; project memory identity must continue to use the session workspace root.
  const memoryRoot = resolveEnabledProjectMemoryRoot(runtime.config, runtime.workspaceRoot);
  if (!memoryRoot) return;
  if (runtime.isRemoteWorkspace()) return;
  if (!runtime.sessionStore || !runtime.fileSystemPort) return;

  const snapshotBase = captureProjectMemoryAgentContext(runtime, {
    memoryRoot,
    model: input.model,
    operation: "project_memory_extract",
    traceContext: input.traceContext,
  });
  const snapshotBoundaryMessageId = runtime.latestConversationMessageId;
  if (!snapshotBoundaryMessageId) return;
  const durableMessages = runtime.sessionStore.messages({ sessionID: runtime.sessionId });
  const session = runtime.sessionStore.getSession(runtime.sessionId);
  const snapshot = Promise.all([durableMessages, session]).then(
    ([messages, scheduledSession]): ProjectMemoryExtractionSnapshot => {
      const activeMessages = selectActiveConversationBranch(messages, {
        branchCutAfterMessageId: scheduledSession?.revert?.branchCutAfterMessageID,
        rewindCreatedMessageId: scheduledSession?.revert?.createdMessageID,
        rewindKeptMessageIds: scheduledSession?.revert?.keptMessageIDs,
        rewindTargetMessageId: scheduledSession?.revert?.targetMessageID,
      });
      const boundaryIndex = activeMessages.findIndex(
        (message) => message.info.id === snapshotBoundaryMessageId,
      );
      if (boundaryIndex < 0) {
        throw new Error("Extraction boundary is missing from the scheduled active branch");
      }
      return {
        ...snapshotBase,
        boundaryMessageId: snapshotBoundaryMessageId,
        // Private `!!` rows never reach the extraction agent (specs/composer-context-references.md).
        durableMessages: modelVisibleMessages(activeMessages.slice(0, boundaryIndex + 1)),
      };
    },
  );

  runtime.memoryExtractionScheduler ??= createMemoryExtractionScheduler((extraction) =>
    executeProjectMemoryExtraction(runtime, extraction),
  );
  runtime.memoryExtractionScheduler.schedule(snapshot);
  touchIdleMemoryConsolidation(runtime, memoryRoot);
}

export async function drainMemoryExtractions(
  this: AgentRuntimeInternal,
  timeoutMs: number | null = EXTRACTION_DRAIN_TIMEOUT_MS,
): Promise<void> {
  const scheduler = this.memoryExtractionScheduler;
  if (!scheduler) return;
  // The benchmark clear waits for the natural end; a normal session close still keeps the original reservations cancellable.
  if (timeoutMs === null) {
    await scheduler.drain();
    return;
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      scheduler.drain(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function executeProjectMemoryExtraction(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal: AbortSignal;
    messageCount: number;
    snapshot: ProjectMemoryExtractionSnapshot;
  },
) {
  const telemetry = runtime.agentTelemetry.detached({
    causation: input.snapshot.causation,
    executionKind: "background",
    operation: "project_memory_extract",
    targetKind: "project_memory",
    traceContext: input.snapshot.traceContext,
    trigger: "scheduler",
  });

  return telemetry.run(async () => {
    try {
      // The user's exclusions (specs/memory-review-corrections.md): an excluded task is no longer a
      // memory source; excluded phrases and deleted memories are named in the prompt. An unreadable
      // state file stops extraction rather than ignoring them.
      const store = new FileMemoryStore({
        fileSystem: runtime.fileSystemPort!,
        rootDir: input.snapshot.memoryRoot,
        signal: input.abortSignal,
      });
      const state = await store.readState();
      if (state.exclusions.some((exclusion) => exclusion.kind === "task" && exclusion.taskId === String(runtime.sessionId))) {
        telemetry.finishCompleted();
        return "no-op" as const;
      }
      // Hidden memories stay out of the extraction request too, like every other derived view.
      const hidden = await hiddenMemoryFiles(store, state.exclusions);
      const manifest = (
        await scanMemoryManifest({
          fileSystem: runtime.fileSystemPort!,
          rootDir: input.snapshot.memoryRoot,
          signal: input.abortSignal,
        })
      ).filter(
        (entry) => !hidden.has(entry.filename) && !lineHasExcludedPhrase(`${entry.filename} ${entry.description ?? ""}`, state.exclusions),
      );
      if (input.abortSignal.aborted) {
        telemetry.finishCancelled("abort_signal");
        return "aborted" as const;
      }
      const prompt = buildMemoryExtractionPrompt({
        manifest,
        messageCount: input.messageCount,
        exclusions: {
          phrases: state.exclusions.filter((exclusion) => exclusion.kind === "phrase").length,
          deleted: state.exclusions.filter((exclusion) => exclusion.kind === "deleted").length,
        },
        // Compact offers MemoryRetain without MemoryEdit (specs/agent-memory.md "Tools").
        memoryToolsAvailable: input.snapshot.tools.some((tool) => tool.name === "MemoryRetain"),
        memoryEditAvailable: input.snapshot.tools.some((tool) => tool.name === "MemoryEdit"),
      });
      const providerMessages = buildProjectMemoryAgentProviderMessages(
        runtime,
        input.snapshot,
        prompt,
      );
      const executor = createProjectMemoryAgentToolExecutor(runtime, input.snapshot);

      await runMemoryAgentLoop({
        abortSignal: input.abortSignal,
        executeTool: (toolCall, options) =>
          executor.execute(toolCall, {
            signal: options.abortSignal,
            traceContext: input.snapshot.traceContext,
          }),
        maxTurns: EXTRACTION_MAX_TURNS,
        messages: providerMessages,
        model: input.snapshot.model,
        rootDir: input.snapshot.memoryRoot,
        tools: input.snapshot.tools,
        workingDirectory: input.snapshot.workingDirectory,
        workspaceRoot: input.snapshot.workspaceRoot,
      });
      telemetry.finishCompleted();
      return "success" as const;
    } catch (error) {
      if (input.abortSignal.aborted || isAbortError(error)) {
        telemetry.finishCancelled("abort_signal");
        return "aborted" as const;
      }
      telemetry.finishFailed("execute", "internal", error);
      return "error" as const;
    }
  });
}

/** `name.md` and `archive/name.md` paths of memories an exclusion hides. */
async function hiddenMemoryFiles(store: FileMemoryStore, exclusions: readonly MemoryExclusion[]): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (exclusions.length === 0) return hidden;
  const [current, archived] = await Promise.all([store.list(), store.list({ archived: true })]);
  for (const record of current) if (memoryHiddenBy(record, exclusions)) hidden.add(`${record.name}.md`);
  for (const record of archived) if (memoryHiddenBy(record, exclusions)) hidden.add(`archive/${record.name}.md`);
  return hidden;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
