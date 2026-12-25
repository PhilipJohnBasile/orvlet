// Diff line menu → Comment… (specs/native-desktop-edges.md, "Diff viewer"): sends an anchored code
// comment (file, lines, quoted code, comment) to the open task as a steer, through the task's own
// workspace connection. The text is the same code-comment block the composer sends, so the
// transcript shows it the same way.
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import type { DiffLineComment } from "@/lib/diffLineText.js";
import { buildPromptWithCodeComments } from "@/lib/codeCommentContext.js";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import {
  acquireWorkspaceConnection,
  type WorkspaceConnectionAgentService,
} from "@/v4/workspaceConnectionRegistry.js";

const REMOVED_LINES_NOTE =
  "(These lines were removed; the line numbers refer to the previous version of the file.)";

/** The message text for a diff comment. Pure. */
export function buildDiffCommentMessage(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  comment: DiffLineComment;
}): string {
  return buildDiffCommentsMessage({
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    intro: "",
    comments: [{ path: input.path, comment: input.comment }],
  });
}

/** One message with several diff comments after an introduction (Apply fixes). Pure. */
export function buildDiffCommentsMessage(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  intro: string;
  comments: ReadonlyArray<{ path: string; comment: DiffLineComment }>;
}): string {
  return buildPromptWithCodeComments(
    input.intro,
    input.comments.map(({ path, comment }) => {
      const { range } = comment;
      const startLine = Math.min(range.start, range.end);
      const endLine = Math.max(range.start, range.end);
      return {
        id: `diff-comment-${path}-${startLine}-${endLine}`,
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        sourcePath: path,
        sourceTitle: path.split(/[\\/]/u).filter(Boolean).pop() ?? path,
        startLine,
        endLine,
        selectedText: comment.code,
        comment: range.side === "deletions" ? `${comment.comment}\n${REMOVED_LINES_NOTE}` : comment.comment,
      };
    }),
  );
}

function isAccepted(ack: CommandAck): boolean {
  return ack.status === "accepted" || ack.status === "duplicate";
}

/** Why a task refused a message, in words for the person who sent it (specs/review-feedback.md). */
export function describeSteerRejection(ack: Pick<CommandAck, "status" | "reasonCode" | "message">): string {
  const detail = ack.message?.trim();
  if (detail && detail.length <= 200) return detail;
  const code = ack.reasonCode?.toLowerCase() ?? "";
  if (/credential|auth|key/u.test(code)) return "No credentials are set for this task's model.";
  if (/model/u.test(code)) return "This task has no model selected.";
  if (/detach|owner|lease|readonly/u.test(code)) return "This task is open in another window or detached.";
  return ack.reasonCode ? `The task did not accept the message (${ack.reasonCode}).` : "The task did not accept the message.";
}

export type SteerSendResult = { ok: true } | { ok: false; reason: string };

/**
 * Sends text to the open task as a steer (it joins the running turn, or starts one when the task is
 * idle) through the task's own workspace connection. Shared by diff comments and the conflict
 * view's "Ask the agent to resolve" (specs/merge-conflicts.md).
 */
export async function sendSteerTextToTask(input: SteerTextInput): Promise<boolean> {
  const result = await sendSteerTextToTaskWithReason(input);
  if (!result.ok) input.onRejected?.(result.reason);
  return result.ok;
}

interface SteerTextInput {
  agentService: WorkspaceConnectionAgentService;
  scope: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };
  taskId: string;
  text: string;
  /** Log label, e.g. "diff-comment"; "steer" when absent (review comments). */
  label?: string;
  /** Called with the reason when the task did not accept the message. */
  onRejected?: (reason: string) => void;
}

/** Like {@link sendSteerTextToTask}, and says why when the task did not accept the message. */
export async function sendSteerTextToTaskWithReason(input: SteerTextInput): Promise<SteerSendResult> {
  const label = input.label ?? "steer";
  const lease = acquireWorkspaceConnection(input.scope, input.agentService);
  lease.activateRemoteService();
  const envelope = createCommandEnvelope({
    type: "sendText",
    sessionId: input.taskId,
    payload: { text: input.text, requestedDelivery: "guide" },
  });
  pendingCommandRegistry.record(envelope);
  try {
    const ack = await lease.transport.sendCommand(envelope);
    pendingCommandRegistry.applyAck(envelope, ack);
    if (!isAccepted(ack)) {
      logger.warn(`[${label}] the task did not accept the message`, {
        status: ack.status,
        reasonCode: ack.reasonCode,
      });
    }
    return isAccepted(ack) ? { ok: true } : { ok: false, reason: describeSteerRejection(ack) };
  } catch (error) {
    logger.warn(`[${label}] sending the message failed`, { error: String(error) });
    return { ok: false, reason: "The message could not be sent to the task." };
  } finally {
    lease.release();
  }
}

export async function sendDiffCommentToTask(input: {
  agentService: WorkspaceConnectionAgentService;
  scope: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };
  taskId: string;
  path: string;
  comment: DiffLineComment;
  onRejected?: (reason: string) => void;
}): Promise<boolean> {
  const text = buildDiffCommentMessage({
    workspacePath: input.scope.workspacePath,
    ...(input.scope.workspaceIdentity ? { workspaceIdentity: input.scope.workspaceIdentity } : {}),
    path: input.path,
    comment: input.comment,
  });
  return await sendSteerTextToTask({
    agentService: input.agentService,
    scope: input.scope,
    taskId: input.taskId,
    text,
    label: "diff-comment",
    ...(input.onRejected ? { onRejected: input.onRejected } : {}),
  });
}

export type ReviewChatResult = { ok: true; taskId: string } | { ok: false; reason: string };

/**
 * Starts a chat of the workspace whose first message is `text` (a review conversation,
 * specs/review-feedback.md), names it, and returns its task id. The same connection a send uses.
 */
export async function createReviewChat(input: {
  agentService: WorkspaceConnectionAgentService;
  scope: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };
  text: string;
  title: string;
}): Promise<ReviewChatResult> {
  const lease = acquireWorkspaceConnection(input.scope, input.agentService);
  lease.activateRemoteService();
  const envelope = createCommandEnvelope({
    type: "createSession",
    sessionId: null,
    payload: { workspaceId: input.scope.workspacePath, firstInput: { text: input.text, mode: "build", planEnabled: false } },
  });
  pendingCommandRegistry.record(envelope);
  try {
    const ack = await lease.transport.sendCommand(envelope);
    pendingCommandRegistry.applyAck(envelope, ack);
    if (!isAccepted(ack) || ack.result?.type !== "createSession") {
      return { ok: false, reason: describeSteerRejection(ack) };
    }
    const taskId = ack.result.sessionId;
    const rename = createCommandEnvelope({ type: "renameSession", sessionId: taskId, payload: { title: input.title } });
    pendingCommandRegistry.record(rename);
    await lease.transport
      .sendCommand(rename)
      .then((renamed) => pendingCommandRegistry.applyAck(rename, renamed))
      .catch((error: unknown) => logger.warn("[review-chat] naming the chat failed", { error: String(error) }));
    return { ok: true, taskId };
  } catch (error) {
    logger.warn("[review-chat] starting the chat failed", { error: String(error) });
    return { ok: false, reason: "The review chat could not be started." };
  } finally {
    lease.release();
  }
}
