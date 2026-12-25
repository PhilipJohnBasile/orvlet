// /fresh, /clone and /handoff in the desktop composer (specs/session-continuation-commands.md).
// The source task is read and summarized through its own workspace agent; the new task starts
// through the window's new-task path. Nothing here keeps task state.
import {
  buildContinuationFirstMessage,
  buildTaskContinuationDigest,
  buildTaskContinuationRequest,
  collectHandoffTouchedPaths,
  evaluateHandoffFirstMessageDrift,
  normalizeTaskContinuationSummary,
  TASK_CONTINUATION_QUERY_SOURCE,
  TASK_CONTINUATION_TIMEOUT_MS,
  type HandoffDriftReport,
  type HandoffWorkspaceMarker,
  type ModelSelection,
  type OrvletMessageWithParts,
} from "@orvlet/shared";
import {
  STATE_FILE_HANDOFF_COMMAND,
  buildFreshSessionContinuationPrompt,
  buildStateFileHandoffBrief,
  serializeStateFileHandoffMarkdown,
  type StateFileHandoffBrief,
} from "@orvlet/shared/state-file-handoff";
import type { SuggestedTaskStartRequest } from "@/lib/suggestedTaskStart.js";

/** The `/` menu entries; `/fresh`, `/handoff`, and `/handoff-file` take an argument, so choosing them inserts text. */
export const SESSION_CONTINUATION_APP_COMMANDS = [
  {
    value: "fresh",
    insertText: "/fresh ",
    description: "Start a new task in this project with a short summary of this one · /fresh [next step]",
    keywords: ["fresh", "new task", "summary", "continue", "clean context"],
  },
  {
    value: "clone",
    description: "Copy this task with its whole history into a new task",
    keywords: ["clone", "copy", "duplicate", "fork"],
  },
  {
    value: "handoff",
    insertText: "/handoff ",
    description: "Hand this task to another model or provider with a generated summary · /handoff [focus]",
    keywords: ["handoff", "hand off", "model", "provider", "switch", "summary"],
  },
  {
    value: STATE_FILE_HANDOFF_COMMAND.slice(1),
    insertText: `${STATE_FILE_HANDOFF_COMMAND} `,
    description:
      "Write an editable Markdown state brief (.orvlet/handoffs/) and start a linked fresh session · /handoff-file [--file=<path>] [note]",
    keywords: ["handoff-file", "state file", "markdown", "brief", "fresh session", "handoff"],
  },
] as const;

export interface ContinuationRefusalInput {
  kind: "fresh" | "clone" | "handoff" | "handoff-file";
  attachments: number;
  temporary: boolean;
  activeWork: boolean;
  hasFinishedTurn: boolean;
}

/** Why the command cannot run now, or null. */
export function refuseTaskContinuation(input: ContinuationRefusalInput): string | null {
  if (input.attachments > 0) return `/${input.kind} does not take attachments.`;
  if (input.temporary) return "Temporary chats cannot be continued.";
  if (input.kind === "clone") return input.hasFinishedTurn ? null : "/clone needs at least one finished turn.";
  if (input.activeWork) return `Wait for this task to finish or stop it before /${input.kind}.`;
  return null;
}

export interface ContinuationTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
  workspaceMarker?: HandoffWorkspaceMarker | null;
}

/** The agent calls the command needs, routed by the target workspace (IOrvletAgentService). */
export interface TaskContinuationDeps {
  readSession(params: ContinuationTarget & { runtimePolicy: "start-if-needed" }): Promise<{
    session: { title: string; model?: ModelSelection };
    settings: { model: { current?: ModelSelection | null } };
    messages: OrvletMessageWithParts[];
  }>;
  /** Records HEAD, branch, dirty state and the touched files for a /handoff brief (row 1698). */
  readWorkspaceMarker?(target: ContinuationTarget, touchedPaths: readonly string[]): Promise<HandoffWorkspaceMarker | null>;
  /** Writes the editable Markdown state-file handoff brief for `/handoff-file` (row 3280). */
  writeHandoffFile?(
    target: ContinuationTarget,
    params: { relativeFilePath: string; markdown: string; brief: StateFileHandoffBrief },
  ): Promise<{ filePath: string }>;
  generateWorkspaceText(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    selection: ModelSelection;
    messages: { role: "system" | "user"; content: string }[];
    querySource: string;
    maxOutputTokens: number;
    requestTimeoutMs: number;
  }): Promise<{ text: string }>;
  startTask(request: SuggestedTaskStartRequest): boolean;
  notify(message: string): void;
}

const running = new Set<string>();

function targetKey(target: ContinuationTarget): string {
  return `${target.workspaceIdentity?.trim() || target.workspacePath}\u0000${target.sessionId}`;
}

export type TaskSummaryOutcome =
  | { status: "ok"; title: string; summary: string; touchedPaths: string[] }
  | { status: "refused" | "failed"; message: string };

/**
 * Reads the task through its own agent and summarizes it with the task's own model (the `/fresh`
 * or `/handoff` shape). Shared by `/fresh`, `/handoff` and `/worktree`; never throws.
 */
export async function summarizeTaskForContinuation(
  deps: Pick<TaskContinuationDeps, "readSession" | "generateWorkspaceText">,
  target: ContinuationTarget,
  kind: "fresh" | "handoff",
  focus?: string,
): Promise<TaskSummaryOutcome> {
  try {
    const snapshot = await deps.readSession({ ...target, runtimePolicy: "start-if-needed" });
    const digest = buildTaskContinuationDigest(snapshot.messages);
    if (!digest.trim()) return { status: "refused", message: "Nothing to summarize yet." };
    const model = snapshot.settings.model.current ?? snapshot.session.model;
    if (!model) return { status: "refused", message: "Choose a model for this task first." };
    const request = buildTaskContinuationRequest(kind, {
      title: snapshot.session.title,
      digest,
      ...(focus ? { focus } : {}),
    });
    const result = await deps.generateWorkspaceText({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
      selection: model,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.prompt },
      ],
      querySource: TASK_CONTINUATION_QUERY_SOURCE,
      maxOutputTokens: request.maxOutputTokens,
      requestTimeoutMs: TASK_CONTINUATION_TIMEOUT_MS,
    });
    const summary = normalizeTaskContinuationSummary(result.text);
    if (!summary) return { status: "failed", message: "Could not summarize this task: the model returned no text." };
    return {
      status: "ok",
      title: snapshot.session.title,
      summary,
      touchedPaths: collectHandoffTouchedPaths(snapshot.messages, target.workspacePath),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { status: "failed", message: `Could not summarize this task: ${reason}` };
  }
}

/** Claims the one summary slot of a task; false when a summary for it is already running. */
export function claimContinuationSlot(target: ContinuationTarget): (() => void) | null {
  const key = targetKey(target);
  if (running.has(key)) return null;
  running.add(key);
  return () => running.delete(key);
}

/**
 * Summarizes the task with its own model and opens the new task in the task's own project. The
 * target is captured by the caller when the command is sent, so a switch to another task while the
 * summary runs cannot move the new task elsewhere.
 */
export async function runTaskContinuation(
  deps: TaskContinuationDeps,
  target: ContinuationTarget,
  command:
    | { kind: "fresh"; nextStep?: string }
    | { kind: "handoff"; focus?: string }
    | { kind: "handoff-file"; relativeFilePath?: string; note?: string },
): Promise<"started" | "refused" | "failed"> {
  if (command.kind === "handoff-file") {
    return runStateFileHandoffContinuation(deps, target, command);
  }
  const release = claimContinuationSlot(target);
  if (!release) {
    deps.notify("A summary for this task is already being prepared.");
    return "refused";
  }
  try {
    deps.notify("Summarizing this task…");
    const focus = command.kind === "handoff" ? command.focus : undefined;
    const outcome = await summarizeTaskForContinuation(deps, target, command.kind, focus);
    if (outcome.status !== "ok") {
      deps.notify(outcome.message);
      return outcome.status;
    }
    const summary = outcome.summary;
    const nextStep = command.kind === "fresh" ? command.nextStep : undefined;
    const workspaceMarker =
      command.kind === "handoff"
        ? (target.workspaceMarker ??
          (await deps.readWorkspaceMarker?.(target, outcome.touchedPaths).catch(() => null)) ??
          null)
        : null;
    const prompt = buildContinuationFirstMessage(command.kind, {
      title: outcome.title,
      summary,
      ...(nextStep ? { nextStep } : {}),
      ...(focus ? { focus } : {}),
      ...(workspaceMarker ? { workspaceMarker } : {}),
    });
    const started = deps.startTask({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      prompt,
      // Only /fresh with a next step sends; /handoff always waits for the user's model choice.
      submit: command.kind === "fresh" && Boolean(nextStep),
    });
    if (!started) {
      deps.notify("Could not open a new task in this window.");
      return "failed";
    }
    if (command.kind === "handoff") deps.notify("Choose the model or provider to continue with, then send.");
    return "started";
  } finally {
    release();
  }
}

function defaultHandoffRelativeFilePath(sourceTaskId: string, createdAt: string): string {
  const stamp = createdAt
    .replace(/[:.]/gu, "-")
    .replace(/[^a-zA-Z0-9T-]/gu, "")
    .slice(0, 20);
  const slug =
    sourceTaskId
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48) || "task";
  return `.orvlet/handoffs/${slug}-${stamp || "handoff"}.md`;
}

function extractStateFileFactsFromMessages(
  messages: readonly OrvletMessageWithParts[],
  fallbackTitle: string,
): {
  goal: string;
  verifiedTestResults: string[];
  blockers: string[];
} {
  let firstUserText = "";
  const verifiedTestResults: string[] = [];
  const blockers: string[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "text") {
        const text = (part as { text?: unknown; synthetic?: unknown }).text;
        if ((part as { synthetic?: unknown }).synthetic === true || typeof text !== "string") continue;
        const trimmed = text.trim();
        if (!trimmed) continue;
        if (message.info.role === "user" && !firstUserText) {
          firstUserText = trimmed;
        }
        for (const line of trimmed.split(/\r?\n/u)) {
          if (/\b(?:pass(?:ed|ing)?|test(?:s)?\s+green|\d+\/\d+\s+passed|typecheck|lint)\b/iu.test(line)) {
            verifiedTestResults.push(line.replace(/^[-*+]\s+/u, "").trim());
          }
        }
      } else if (part.type === "tool") {
        const tool = part as {
          tool?: unknown;
          state?: { status?: unknown; error?: unknown };
        };
        if (tool.state?.status === "error" && typeof tool.state.error === "string" && tool.state.error.trim()) {
          blockers.push(`${String(tool.tool ?? "tool")}: ${tool.state.error.trim()}`);
        }
      }
    }
  }
  const goal = (fallbackTitle.trim() || firstUserText || "Continue the current workspace task.").slice(0, 1200);
  return { goal, verifiedTestResults, blockers };
}

/**
 * Executes `/handoff-file [--file=<path>] [note]`: builds a deterministic Markdown state-file
 * handoff brief, writes it through `deps.writeHandoffFile` when provided, and opens a fresh
 * continuation task prefilled with the lossless state-file continuation prompt (row 3280).
 */
export async function runStateFileHandoffContinuation(
  deps: TaskContinuationDeps,
  target: ContinuationTarget,
  command: { kind: "handoff-file"; relativeFilePath?: string; note?: string },
): Promise<"started" | "refused" | "failed"> {
  const release = claimContinuationSlot(target);
  if (!release) {
    deps.notify("A handoff for this task is already being prepared.");
    return "refused";
  }
  try {
    const snapshot = await deps.readSession({ ...target, runtimePolicy: "start-if-needed" });
    if (snapshot.messages.length === 0 && !snapshot.session.title.trim()) {
      deps.notify("Nothing to hand off yet.");
      return "refused";
    }
    const createdAt = new Date().toISOString();
    const touchedPaths = collectHandoffTouchedPaths(snapshot.messages, target.workspacePath);
    const extracted = extractStateFileFactsFromMessages(snapshot.messages, snapshot.session.title);
    const nextStep =
      command.note?.trim() || "Continue from the verified state-file handoff brief.";
    const brief = buildStateFileHandoffBrief({
      sourceTaskId: target.sessionId,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      createdAt,
      trigger: "slash-command",
      goal: extracted.goal,
      verifiedTestResults: extracted.verifiedTestResults,
      editedFiles: touchedPaths,
      blockers: extracted.blockers,
      nextStep,
    });
    const markdown = serializeStateFileHandoffMarkdown(brief);
    const relativeFilePath =
      command.relativeFilePath?.trim() || defaultHandoffRelativeFilePath(target.sessionId, createdAt);
    let handoffFilePath = `${target.workspacePath.replace(/\/+$/u, "")}/${relativeFilePath.replace(/^\/+/u, "")}`;
    if (deps.writeHandoffFile) {
      const written = await deps.writeHandoffFile(target, {
        relativeFilePath,
        markdown,
        brief,
      });
      handoffFilePath = written.filePath;
    }
    const prompt = buildFreshSessionContinuationPrompt({
      brief,
      handoffFilePath,
      ...(command.note?.trim() ? { userNote: command.note.trim() } : {}),
    });
    const started = deps.startTask({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      prompt,
      submit: false,
    });
    if (!started) {
      deps.notify("Could not open a new task in this window.");
      return "failed";
    }
    deps.notify(`Wrote handoff brief to ${relativeFilePath}. Review or edit before sending.`);
    return "started";
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    deps.notify(`Could not create state-file handoff: ${reason}`);
    return "failed";
  } finally {
    release();
  }
}

/**
 * Checks a resumed or prefilled handoff prompt against the current workspace marker and notifies
 * the user when the branch, HEAD commit, dirty files or cited symbols drifted (row 1698).
 */
export function verifyResumedHandoffDrift(
  firstMessageText: string,
  currentWorkspace: HandoffWorkspaceMarker | null | undefined,
  notify?: (message: string) => void,
): HandoffDriftReport {
  const report = evaluateHandoffFirstMessageDrift(firstMessageText, currentWorkspace);
  if (report.status === "changed" && notify) {
    notify(report.summary);
  }
  return report;
}
