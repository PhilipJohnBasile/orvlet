// `/cd` and `/pwd` (specs/core-slash-commands.md, "Working folder"): read or move the task's working
// folder inside its project. The runtime owns the folder (`workingDirectory`); tool calls resolve
// relative paths against it. The project (workspace root and identity) never changes. Each command
// is a local turn of its own, like `/reload`: no model request, one notice row.

import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  CoreErrorType,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  runWithContextAsync,
} from "../deps.js";
import type { SessionEvent, TraceContext, TurnId } from "../deps.js";
import {
  appendTurnOutcomeEvent,
  createTurnFailureError,
  throwIfTurnAborted,
} from "../helpers/index.js";
import { resolveRuntimeProjectFolders } from "../helpers/project-folders.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { recordTurnUsageFact } from "./usage-observability.js";

export type WorkingFolderCommand = { kind: "pwd" } | { kind: "cd"; target?: string };

/** `/pwd` alone, or `/cd` with an optional folder. */
export function parseWorkingFolderCommand(input: string): WorkingFolderCommand | null {
  const trimmed = input.trim();
  if (trimmed === "/pwd") return { kind: "pwd" };
  const match = /^\/cd(?:\s+([\s\S]+))?$/u.exec(trimmed);
  if (!match) return null;
  const target = match[1]?.trim().replace(/^(["'])(.*)\1$/u, "$2").trim();
  return target ? { kind: "cd", target } : { kind: "cd" };
}

type WorkingFolderRuntime = Pick<AgentRuntimeInternal, "workingDirectory" | "workspaceRoot" | "executionPort"> & {
  config: { workspaceIdentity?: { toString(): string } | string };
  setWorkingDirectory(cwd: string): void;
};

export interface WorkingFolderOutcome {
  ok: boolean;
  summary: string;
  workingDirectory: string;
  changed: boolean;
}

function isInsideOrSame(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function realOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/** The project folder and its usable additional folders, as written and after resolving links. */
async function projectBoundaries(runtime: WorkingFolderRuntime): Promise<{ folders: string[]; extra: string[] }> {
  const extra = await resolveRuntimeProjectFolders(runtime);
  const folders: string[] = [];
  for (const folder of [runtime.workspaceRoot, ...extra]) {
    folders.push(resolve(folder));
    const real = await realOrUndefined(folder);
    if (real && real !== resolve(folder)) folders.push(real);
  }
  return { folders, extra };
}

function describeFolders(runtime: WorkingFolderRuntime, extra: readonly string[]): string {
  const lines = [`Project folder: ${runtime.workspaceRoot}`];
  if (extra.length > 0) lines.push(`Additional project folders: ${extra.join(", ")}`);
  return lines.join("\n");
}

/** Runs `/pwd` or `/cd` against the runtime's working folder. Refusals change nothing. */
export async function runWorkingFolderCommand(
  runtime: WorkingFolderRuntime,
  command: WorkingFolderCommand,
  options: { homeDir?: string } = {},
): Promise<WorkingFolderOutcome> {
  const current = runtime.workingDirectory;
  const { folders, extra } = await projectBoundaries(runtime);
  if (command.kind === "pwd") {
    return {
      ok: true,
      changed: false,
      workingDirectory: current,
      summary: `Working folder: ${current}\n${describeFolders(runtime, extra)}`,
    };
  }
  const refuse = (reason: string): WorkingFolderOutcome => ({
    ok: false,
    changed: false,
    workingDirectory: current,
    summary: `${reason} The working folder stays ${current}.`,
  });
  const requested = command.target ?? runtime.workspaceRoot;
  const home = options.homeDir ?? homedir();
  const expanded =
    requested === "~" ? home : requested.startsWith("~/") ? resolve(home, requested.slice(2)) : requested;
  const target = resolve(current, expanded);
  let info;
  try {
    info = await stat(target);
  } catch {
    return refuse(`${target} does not exist.`);
  }
  if (!info.isDirectory()) return refuse(`${target} is not a folder.`);
  const real = await realOrUndefined(target);
  const lexicalInside = folders.some((folder) => isInsideOrSame(target, folder));
  const realInside = real !== undefined && folders.some((folder) => isInsideOrSame(real, folder));
  // A link inside the project that points outside it is outside: both views must agree.
  if (!lexicalInside && !realInside) {
    return refuse(
      `${target} is outside this project. To work there, add it in Settings → Project folders, or open it as its own project.`,
    );
  }
  if (real !== undefined && !realInside) {
    return refuse(`${target} leads outside this project through a link.`);
  }
  const next = lexicalInside ? target : real!;
  runtime.setWorkingDirectory(next);
  return {
    ok: true,
    changed: next !== current,
    workingDirectory: next,
    summary: `Working folder: ${next}`,
  };
}

/** What the model is told after `/cd`, so it resolves relative paths against the new folder. */
export function formatWorkingFolderNotice(workingDirectory: string, projectRoot: string): string {
  return `The user changed this task's working folder with /cd. It is now ${workingDirectory} (project folder: ${projectRoot}). Relative paths in tool calls and shell commands now resolve against it.`;
}

export async function executeWorkingFolderCommand(
  this: AgentRuntimeInternal,
  input: string,
  command: WorkingFolderCommand,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
): Promise<TurnResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  // A local, non-steerable command turn, reported with the same kind as `/reload`.
  const activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "rewind", false);

  return runWithContextAsync(turnTraceContext, async () => {
    await this.ensureSessionPersisted(input, turnTraceContext);
    const turnStartedEvent = this.createEvent(
      SessionEventType.TurnStarted,
      { turnNumber: this.turnNumber, input, inputId },
      turnTraceContext,
    );
    await this.appendEvent(turnStartedEvent, turnTraceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      const outcome =
        this.config.subagentContext || this.config.workflowActor
          ? {
              ok: false,
              changed: false,
              workingDirectory: this.workingDirectory,
              summary: `/${command.kind} is not available in a subagent or workflow actor task.`,
            }
          : await runWorkingFolderCommand(this, command);
      throwIfTurnAborted(abortSignal);
      if (outcome.changed) {
        this.messageHistory.addAttachment(
          "working_folder_change",
          formatWorkingFolderNotice(outcome.workingDirectory, this.workspaceRoot),
        );
      }
      const reported = this.createEvent(
        SessionEventType.WorkingFolderReported,
        { summary: outcome.summary, workingDirectory: outcome.workingDirectory },
        turnTraceContext,
      );
      await this.appendEvent(reported, turnTraceContext);
      events.push(reported);

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response: outcome.summary,
          tokenCount: 0,
          usage: turnUsage,
          toolCallCount: 0,
          duration: Date.now() - startedAt,
          resultType: "success",
          cacheStats: this.messageHistory.getCacheStats(),
          inputId,
        },
        turnTraceContext,
      );
      await this.appendEvent(completeEvent, turnTraceContext);
      events.push(completeEvent);
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        events,
        startedAt,
        status: "completed",
        traceContext: turnTraceContext,
        turnId,
      });
      this.turnNumber++;
      const projection = await this.rebuildProjection();
      return {
        response: outcome.summary,
        turnId,
        traceId: turnTraceContext.traceId,
        usage: turnUsage,
        events,
        projection,
      };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, "Working folder command failed");
      await appendTurnOutcomeEvent(this, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "working_folder",
        inputId,
        traceContext: turnTraceContext,
        fallbackMessage: "Working folder command failed",
        logEvent: "working_folder.failed",
        logLabel: "Working folder",
      });
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        error: coreError,
        events,
        startedAt,
        status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
        traceContext: turnTraceContext,
        turnId,
      });
      throw coreError;
    }
  }).finally(() => {
    this.finishActiveTurn(activeTurn);
  });
}

/**
 * After a resume the runtime starts in the task's folder again. When the restored conversation says
 * `/cd` moved it elsewhere, the model is told once that relative paths resolve there again.
 */
export function announceWorkingFolderAfterResume(runtime: AgentRuntimeInternal): void {
  const notices = runtime.messageHistory
    .borrowReadOnlyRuntimeEntries()
    .filter((entry) => entry.kind === "attachment" && entry.metadata?.source === "working_folder_change");
  const last = notices.at(-1);
  if (!last || last.kind !== "attachment") return;
  const notice = formatWorkingFolderResetNotice(runtime.workingDirectory);
  if (last.content === notice || last.content.includes(`It is now ${runtime.workingDirectory} `)) return;
  runtime.messageHistory.addAttachment("working_folder_change", notice);
}

export function formatWorkingFolderResetNotice(workingDirectory: string): string {
  return `This task was reopened, so its working folder is ${workingDirectory} again (a folder chosen earlier with /cd is not kept). Relative paths in tool calls and shell commands resolve against it.`;
}
