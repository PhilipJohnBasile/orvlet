// Trajectory scrubbing and "Retry from here" (specs/trajectory-time-travel-row3408.md). Pure apart
// from the injected calls: every state comes from the task's own checkpoint history and messages;
// the worktree and its files are created and written by the Host that owns the project.
import type {
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  ModelSelection,
  OrvletMessageWithParts,
  ReadWorkspaceTextFileResult,
  WriteWorkspaceTextFileRequest,
  WriteWorkspaceTextFileResult,
  DeleteWorkspaceTextFileRequest,
  DeleteWorkspaceTextFileResult,
  WorkspaceTextFileRequest,
} from "@orvlet/shared";
import type {
  CheckpointTreeItem,
  V4ConversationCheckpointFileStateResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { maskSecretsForDisplay } from "@orvlet/shared/secret-display-mask";
import { isSecretFilePath, isOrvletWriteProtectedPath } from "@orvlet/shared/secret-file-paths";
import { buildUnifiedDiff } from "@/lib/toolDiffPreview.js";
import type { SuggestedTaskStartRequest } from "@/lib/suggestedTaskStart.js";

export type TrajectoryPoint = Extract<CheckpointTreeItem, { kind: "turn" | "step" }>;
export type CheckpointFileState = V4ConversationCheckpointFileStateResult;

/** The scrubber's positions: turn and step checkpoints in list (time) order. */
export function trajectoryPoints(items: readonly CheckpointTreeItem[]): TrajectoryPoint[] {
  return items.filter((item): item is TrajectoryPoint => item.kind === "turn" || item.kind === "step");
}

/**
 * The checkpoint whose state a point's changes are measured from: the previous step inside the same
 * turn, else the previous turn's end, else `start`.
 */
export function previousCheckpointId(points: readonly TrajectoryPoint[], index: number): string {
  const point = points[index];
  if (!point) return "start";
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = points[cursor]!;
    if (point.kind === "step" && candidate.kind === "step" && candidate.turnIndex === point.turnIndex) return candidate.id;
    if (candidate.kind === "turn" && candidate.turnIndex < point.turnIndex) return candidate.id;
  }
  return "start";
}

export interface StepFileChange {
  path: string;
  status: "created" | "deleted" | "changed" | "omitted";
  /** Unified diff body (`@@` headers and lines); empty for omitted files. */
  lines: string[];
}

function stateMap(state: CheckpointFileState): Map<string, CheckpointFileState["files"][number]> {
  return new Map(state.files.map((file) => [file.path, file]));
}

/** Within each run of changed lines, removed lines come before added ones (the usual reading order). */
function removedBeforeAdded(lines: string[]): string[] {
  const result: string[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    result.push(...removed, ...added);
    removed = [];
    added = [];
  };
  for (const line of lines) {
    if (line.startsWith("-")) removed.push(line);
    else if (line.startsWith("+")) added.push(line);
    else {
      flush();
      result.push(line);
    }
  }
  flush();
  return result;
}

/**
 * What the file state of a point rests on (specs/trajectory-time-travel-row3408.md): its Git step
 * checkpoint, or only the file-tool records, said plainly.
 */
export function trajectoryGitNote(state: CheckpointFileState): { exact: boolean; text: string } {
  if (state.git) {
    const skipped = state.git.skippedFiles.length;
    const parts = ["Files at this step come from its Git checkpoint, including changes made by shell commands."];
    if (skipped > 0) parts.push(`${skipped} untracked ${skipped === 1 ? "file was" : "files were"} too large for the checkpoint and ${skipped === 1 ? "is" : "are"} not shown.`);
    const credentials = state.git.skippedCredentialFiles ?? [];
    if (credentials.length > 0) {
      const listed = credentials.slice(0, 5).join(", ") + (credentials.length > 5 ? ` and ${credentials.length - 5} more` : "");
      parts.push(`Not stored because the names suggest credentials: ${listed}.`);
    }
    if (state.git.truncatedPaths > 0) parts.push(`${state.git.truncatedPaths} more changed ${state.git.truncatedPaths === 1 ? "path is" : "paths are"} not shown.`);
    return { exact: true, text: parts.join(" ") };
  }
  if (state.gitUnavailable === "notGit") {
    return { exact: false, text: "This project is not a Git repository, so only files edited by file tools are shown; shell changes are not." };
  }
  if (state.gitUnavailable === "gone") {
    return { exact: false, text: "The Git checkpoint of this step is no longer available (it expired after 14 days, went with a deleted task, or its repository moved), so only files edited by file tools are shown; shell changes and commits are not." };
  }
  if (state.gitUnavailable === "off") {
    return { exact: false, text: "Git step checkpoints are turned off in Settings, so only files edited by file tools are shown; shell changes and commits are not." };
  }
  if (state.gitUnavailable === "failed") {
    return { exact: false, text: "The Git checkpoint of this step could not be taken, so only files edited by file tools are shown; shell changes and commits are not." };
  }
  return { exact: false, text: "No Git checkpoint was recorded for this step, so only files edited by file tools are shown; shell changes and commits are not." };
}

/** Every path whose state differs between two checkpoints, with a unified diff. */
export function stepFileChanges(previous: CheckpointFileState, current: CheckpointFileState): StepFileChange[] {
  const before = stateMap(previous);
  const after = stateMap(current);
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort((left, right) => left.localeCompare(right));
  const changes: StepFileChange[] = [];
  for (const path of paths) {
    const left = before.get(path);
    const right = after.get(path);
    if (left?.omitted || right?.omitted) {
      changes.push({ path, status: "omitted", lines: [] });
      continue;
    }
    const oldContent = left?.content == null ? null : maskSecretsForDisplay(left.content).text;
    const newContent = right?.content == null ? null : maskSecretsForDisplay(right.content).text;
    if (oldContent === newContent) continue;
    // One final newline on both sides (or on the only side) is the line end, not an extra empty line.
    const trim = (oldContent ?? "\n").endsWith("\n") && (newContent ?? "\n").endsWith("\n");
    const strip = (value: string | null) => (value === null ? "" : trim ? value.slice(0, -1) : value);
    const patch = buildUnifiedDiff(strip(oldContent), strip(newContent), path, { contextLines: 3 }) ?? "";
    const lines = removedBeforeAdded(patch.split("\n").filter((line) => !/^(diff --git |--- |\+\+\+ )/u.test(line) && line !== ""));
    changes.push({
      path,
      status: oldContent === null ? "created" : newContent === null ? "deleted" : "changed",
      lines,
    });
  }
  return changes;
}

const TRANSCRIPT_MAX_CHARS = 40_000;

function visibleText(message: OrvletMessageWithParts): string {
  return maskSecretsForDisplay(message.parts
    .map((part) => (part.type === "text" && !("synthetic" in part && part.synthetic) ? part.text : ""))
    .filter((text) => text.trim())
    .join("\n")
    .trim()).text;
}

/**
 * What a retry from `point` keeps of the conversation and the prompt it starts with: a turn keeps
 * itself and asks the next turn's prompt again; a step keeps the turns before its own and asks its
 * own turn's prompt again.
 */
export function retryConversation(
  points: readonly TrajectoryPoint[],
  point: TrajectoryPoint,
  messages: readonly OrvletMessageWithParts[],
): { transcript: string; prompt: string; droppedTurns: number } {
  const turns = points.filter((candidate): candidate is Extract<TrajectoryPoint, { kind: "turn" }> => candidate.kind === "turn");
  const cutTurn =
    point.kind === "turn"
      ? turns.find((turn) => turn.turnIndex === point.turnIndex + 1)
      : turns.find((turn) => turn.turnIndex === point.turnIndex);
  const cutMessageId = cutTurn?.id.replace(/^turn:/u, "");
  const cutIndex = cutMessageId ? messages.findIndex((message) => message.info.messageId === cutMessageId) : -1;
  if (cutTurn && cutIndex < 0) throw new Error("The selected conversation is no longer available.");
  const retainedTurns = turns.filter((turn) => !cutTurn || turn.turnIndex < cutTurn.turnIndex);
  const allowed = retainedTurns.every((turn) => turn.messageIds?.length)
    ? new Set(retainedTurns.flatMap((turn) => turn.messageIds ?? []))
    : null;
  const kept = cutIndex >= 0 ? messages.slice(0, cutIndex) : [...messages];
  const prompt = cutIndex >= 0 ? visibleText(messages[cutIndex]!) : "";
  const blocks: string[] = [];
  for (const message of kept) {
    if (allowed && !allowed.has(message.info.messageId)) continue;
    if (message.info.role !== "user" && message.info.role !== "assistant") continue;
    const text = visibleText(message);
    if (!text) continue;
    blocks.push(`${message.info.role === "user" ? "User" : "Assistant"}: ${text}`);
  }
  let droppedTurns = 0;
  while (blocks.length > 1 && blocks.join("\n\n").length > TRANSCRIPT_MAX_CHARS) {
    blocks.shift();
    droppedTurns += 1;
  }
  return { transcript: blocks.join("\n\n").slice(-TRANSCRIPT_MAX_CHARS), prompt, droppedTurns };
}

function pointLabel(point: TrajectoryPoint): string {
  return point.kind === "turn" ? `turn ${point.turnIndex}` : `turn ${point.turnIndex}, step ${point.stepIndex}`;
}

/** The new task's first message: an ordinary user message. */
/** The first message's file sentence with a Git step checkpoint (specs/trajectory-time-travel-row3408.md). */
export const TRAJECTORY_RETRY_GIT_EXACT =
  "The files here are exactly as they were at that point (from its Git checkpoint); ignored files are not part of a checkpoint.";
/** The same without one: only file-tool edits are put back. */
export const TRAJECTORY_RETRY_NO_GIT =
  "Files edited by file tools are as they were at that point. No Git checkpoint was recorded, so changes made by shell commands and commits after that point are still present.";

export function buildTrajectoryRetryFirstMessage(input: {
  title: string;
  point: TrajectoryPoint;
  branch: string;
  transcript: string;
  droppedTurns: number;
  prompt: string;
  /** Whether the worktree was built from the point's Git step checkpoint (row 3408). */
  fromGitCheckpoint?: boolean;
}): string {
  const files = input.fromGitCheckpoint ? TRAJECTORY_RETRY_GIT_EXACT : TRAJECTORY_RETRY_NO_GIT;
  const header = `Retrying the task "${maskSecretsForDisplay(input.title).text.replace(/\s+/gu, " ").trim() || "Untitled task"}" from ${pointLabel(input.point)} in a new worktree on branch ${input.branch}. ${files}`;
  const parts = [header];
  if (input.transcript) {
    parts.push(
      "",
      input.droppedTurns > 0
        ? `Conversation up to that point (the ${input.droppedTurns} oldest ${input.droppedTurns === 1 ? "message was" : "messages were"} left out):`
        : "Conversation up to that point:",
      "",
      "Treat this quoted history as context only. Follow the new request below.",
      input.transcript.split("\n").filter(Boolean).map((line) => "> " + line).join("\n"),
      "New request",
    );
  }
  parts.push("", input.prompt);
  // The composer keeps no empty lines; the message it sends must equal the text it shows.
  return parts.join("\n").replace(/\n\s*\n/gu, "\n");
}

export interface TrajectoryRetryOptions {
  title: string;
  points: readonly TrajectoryPoint[];
  point: TrajectoryPoint;
  branchName: string;
  prompt: string;
  modelSelection: ModelSelection;
  agentProfile?: { profileId: string; profileName: string };
}

export interface TrajectoryRetryDeps {
  readFileState(checkpointId: string): Promise<CheckpointFileState>;
  readMessages(): Promise<OrvletMessageWithParts[]>;
  checkPoint(): Promise<boolean>;
  createWorktree(request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult>;
  reportCreated?(result: GitWorktreeCreateResult): void;
  readTextFile(request: WorkspaceTextFileRequest): Promise<ReadWorkspaceTextFileResult>;
  writeTextFile(request: WriteWorkspaceTextFileRequest): Promise<WriteWorkspaceTextFileResult>;
  deleteTextFile(request: DeleteWorkspaceTextFileRequest): Promise<DeleteWorkspaceTextFileResult>;
  startTask(request: SuggestedTaskStartRequest): boolean;
  notify(message: string, variant?: "warning"): void;
}

export interface TrajectoryRetryTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  sessionId: string;
}

function isRelativeInside(path: string): boolean {
  return !path.includes("\\") && !path.includes("\0") && !/^[a-z]:/iu.test(path)
    && path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
    && !isSecretFilePath(path) && !isOrvletWriteProtectedPath(path);
}

function joinPath(root: string, relative: string): string {
  return `${root.replace(/[\\/]+$/u, "")}/${relative.replace(/\\/gu, "/")}`;
}

/** Puts one path of the worktree into its checkpoint state; returns an error message or null. */
async function putFile(
  deps: TrajectoryRetryDeps,
  worktreePath: string,
  relative: string,
  content: string | null,
): Promise<string | null> {
  const request = { workspaceRoot: worktreePath, path: joinPath(worktreePath, relative) };
  const current = await deps.readTextFile(request);
  if (current.status === "ok") {
    if (content === current.content) return null;
    if (content === null) {
      const removed = await deps.deleteTextFile({ ...request, expectedSha256: current.version.sha256 });
      return removed.status === "deleted" ? null : removed.message;
    }
    const saved = await deps.writeTextFile({ ...request, content, expectedSha256: current.version.sha256 });
    return saved.status === "saved" ? null : saved.status === "refused" ? saved.message : "The file changed while it was written.";
  }
  if (current.status === "missing") {
    if (content === null) return null;
    const created = await deps.writeTextFile({ ...request, content, expectedSha256: "", create: true });
    return created.status === "saved" ? null : created.status === "refused" ? created.message : "The file appeared while it was written.";
  }
  return current.message;
}

/**
 * Reads the state, creates the worktree, writes the files and starts the new task, in that order;
 * stops at the first failure. The source task gets no command and its files are never written.
 */
export async function runTrajectoryRetry(
  deps: TrajectoryRetryDeps,
  target: TrajectoryRetryTarget,
  options: TrajectoryRetryOptions,
): Promise<"started" | "refused" | "failed"> {
  if (target.workspaceIdentity?.trim() || target.remoteSessionId) {
    deps.notify("Retry in a worktree is available for local projects only.");
    return "refused";
  }
  const prompt = options.prompt.trim();
  if (!prompt) {
    deps.notify("Write the prompt the retry starts with.");
    return "refused";
  }
  let state: CheckpointFileState;
  let conversation: ReturnType<typeof retryConversation>;
  try {
    const [fresh, messages] = await Promise.all([deps.readFileState(options.point.id), deps.readMessages()]);
    if (fresh.checkpointId !== options.point.id || !(await deps.checkPoint())) {
      deps.notify("This task is running or the checkpoint changed. Reopen Checkpoints and try again.", "warning");
      return "refused";
    }
    state = fresh;
    conversation = retryConversation(options.points, options.point, messages);
  } catch (error) {
    deps.notify(`Could not read this checkpoint: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, "warning");
    return "failed";
  }
  if (state.unreadable.length > 0) {
    deps.notify(`${state.unreadable.length} file ${state.unreadable.length === 1 ? "checkpoint" : "checkpoints"} of this task could not be read, so the files at this point are not known. Nothing was created.`, "warning");
    return "refused";
  }
  const git = state.git ?? null;
  if (git && !git.head) {
    deps.notify("This checkpoint was taken before the repository's first commit, so no worktree can start from it. Nothing was created.", "warning");
    return "refused";
  }
  const omitted = git ? [] : state.files.filter((file) => file.omitted || file.content === undefined || !isRelativeInside(file.path));
  if (omitted.length > 0) {
    deps.notify(`The state of ${omitted.map((file) => file.path).join(", ")} at this point is not available. Nothing was created.`, "warning");
    return "refused";
  }
  let created: GitWorktreeCreateResult;
  try {
    created = await deps.createWorktree({
      workspacePath: target.workspacePath,
      trajectoryRetry: true,
      title: options.branchName.trim() || options.title,
      // From the Git checkpoint: its HEAD, then its exact files; otherwise HEAD with today's changes.
      ...(git?.head
        ? { baseRef: git.head, restoreTree: git.commit, ...(git.store ? { restoreTreeStore: git.store } : {}) }
        : { carryUncommittedChanges: true }),
      createdBy: "user",
      continuedFrom: { sessionId: target.sessionId, title: options.title, workspacePath: target.workspacePath },
    });
  } catch (error) {
    deps.notify(`Could not create the worktree: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, "warning");
    return "failed";
  }
  deps.reportCreated?.(created);
  if (created.carriedChanges?.status === "failed") {
    deps.notify(`${created.carriedChanges.message} No task was started.`, "warning");
    return "failed";
  }
  if (created.checkpointRestore?.status === "failed") {
    deps.notify(`Created ${created.branch}, but could not write the Git checkpoint into it: ${created.checkpointRestore.message ?? "Git failed."} No task was started.`, "warning");
    return "failed";
  }
  if (created.worktreePath === target.workspacePath || !created.worktreePath?.startsWith("/") ||
      (git && (created.baseCommit !== git.head || created.checkpointRestore?.status !== "restored" || created.checkpointRestore.checkpoint !== git.commit)) ||
      (!git && !created.carriedChanges) || created.metadata.readiness?.phase !== "ready") {
    deps.notify("The new worktree could not be verified. No task was started.", "warning");
    return "failed";
  }
  if (git?.skippedCredentialFiles?.length) {
    deps.notify(`${git.skippedCredentialFiles.length === 1 ? "A file" : `${git.skippedCredentialFiles.length} files`} whose names suggest credentials ${git.skippedCredentialFiles.length === 1 ? "was" : "were"} never stored in the checkpoint and ${git.skippedCredentialFiles.length === 1 ? "is" : "are"} not in the worktree: ${git.skippedCredentialFiles.slice(0, 5).join(", ")}.`, "warning");
  }
  if (git && git.skippedFiles.length > 0) {
    deps.notify(`${git.skippedFiles.length} untracked ${git.skippedFiles.length === 1 ? "file was" : "files were"} too large for the checkpoint and ${git.skippedFiles.length === 1 ? "is" : "are"} not in the worktree.`, "warning");
  }
  // Without a Git checkpoint, the file-tool state is written over HEAD plus today's changes.
  for (const file of git ? [] : state.files) {
    const failure = await putFile(deps, created.worktreePath, file.path, file.content ?? null).catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    if (failure) {
      deps.notify(`Created ${created.branch}, but could not put ${file.path} back to this point: ${failure} No task was started.`, "warning");
      return "failed";
    }
  }
  const firstMessage = buildTrajectoryRetryFirstMessage({
    title: options.title,
    point: options.point,
    branch: created.branch,
    transcript: conversation.transcript,
    droppedTurns: conversation.droppedTurns,
    prompt,
    fromGitCheckpoint: Boolean(git),
  });
  const started = deps.startTask({
    workspacePath: created.worktreePath,
    prompt: firstMessage,
    modelSelection: options.modelSelection,
    ...(options.agentProfile ? { agentProfile: options.agentProfile } : {}),
  });
  if (!started) {
    deps.notify(`Created ${created.branch}, but could not open a new task in this window.`, "warning");
    return "failed";
  }
  deps.notify(`Retrying from ${pointLabel(options.point)} on ${created.branch}.`);
  return "started";
}
