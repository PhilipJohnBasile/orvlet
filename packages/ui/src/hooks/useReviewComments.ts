// Review comments of a task (specs/review-feedback.md), read and written on the host that owns the
// workspace. Views of the same task in this window refresh together after a change; the host store
// stays the single owner of the comments.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReviewComment, ReviewCommentAnchor } from "@orvlet/shared";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { createReviewChat, sendSteerTextToTaskWithReason } from "@/lib/diffCommentSteer.js";
import {
  buildReviewFeedbackMessage,
  existingReviewChat,
  groupCommentsForDelivery,
  reviewChatTitle,
  selectCommentsToSend,
  type ReviewSendMode,
} from "@/lib/reviewComments.js";
import { logger } from "@/logger.js";

export interface ReviewCommentsTarget {
  taskId: string | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/** Optional light poll of the Host store (row 2889d): off unless a caller passes it. */
export interface ReviewCommentsPoll {
  ms: number;
  /** Polls only while this holds for the comments last read. */
  when: (comments: readonly ReviewComment[]) => boolean;
}

export interface ReviewCommentsState {
  /** False when the workspace host has no comment store (an older remote host) or no task is open. */
  available: boolean;
  comments: readonly ReviewComment[];
  loading: boolean;
  error: string | null;
  add: (anchor: ReviewCommentAnchor, body: string) => Promise<ReviewComment | null>;
  update: (id: string, change: { body?: string; status?: ReviewComment["status"] }) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  /** Sends the chosen open comments (or only `options.commentIds`) to the task; resolves to the number sent. */
  send: (mode: ReviewSendMode, options?: { commentIds?: readonly string[] }) => Promise<number>;
  /** Element feedback: the reviewed rebase of one element comment onto the element as it is now. */
  reanchor: (id: string) => Promise<boolean>;
  /** Image canvas: sends one prompt to the task as a steer message and marks `ids` sent once it accepts. */
  sendPrompt: (text: string, ids: readonly string[]) => Promise<{ ok: true } | { ok: false; reason: string }>;
}

const versions = new Map<string, number>();
const listeners = new Set<() => void>();

function bump(key: string): void {
  versions.set(key, (versions.get(key) ?? 0) + 1);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function describeError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  // Store errors are written for people ("The comment no longer exists."); others get the fallback.
  return message && message.length < 200 && /^[A-Z]/.test(message) ? message : fallback;
}

export function useReviewComments(target: ReviewCommentsTarget, poll?: ReviewCommentsPoll): ReviewCommentsState {
  const taskId = target.taskId?.trim() || null;
  const resolution = useWorkspaceServicesResolution(
    target.workspacePath,
    target.remoteSessionId ?? null,
    target.workspaceIdentity ?? null,
  );
  const service = resolution.services.reviewCommentService;
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? target.remoteSessionId;
  const key = `${target.workspaceIdentity?.trim() || target.workspacePath}\u0000${taskId ?? ""}`;
  const version = useSyncExternalStore(subscribe, () => versions.get(key) ?? 0, () => 0);
  const [comments, setComments] = useState<readonly ReviewComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const available = Boolean(service && taskId);
  const [pollTick, setPollTick] = useState(0);
  const quietRef = useRef(false);
  const pollMs = poll?.ms;
  const pollWhen = poll?.when;
  const pollActive = Boolean(pollWhen && pollWhen(comments));

  // Row 2889d: the agent writes on the Host without a focus event; re-read quietly while the page is visible and something is awaiting it.
  useEffect(() => {
    if (!service || !taskId || !pollMs || !pollActive) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      quietRef.current = true;
      setPollTick((tick) => tick + 1);
    }, pollMs);
    return () => clearInterval(timer);
  }, [pollActive, pollMs, service, taskId]);

  // A review chat's agent resolves comments on the Host while the window is elsewhere: read again on focus.
  useEffect(() => {
    if (!service || !taskId) return;
    const onFocus = () => bump(key);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [key, service, taskId]);

  useEffect(() => {
    if (!service || !taskId) {
      setComments([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    if (quietRef.current) quietRef.current = false;
    else setLoading(true);
    service
      .list({ taskId })
      .then((next) => {
        if (cancelled) return;
        setComments(next);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        logger.warn("[review-comments] reading comments failed", { error: String(cause) });
        setError("Could not read the review comments.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [service, taskId, version, pollTick]);

  const add = useCallback(
    async (anchor: ReviewCommentAnchor, body: string) => {
      if (!service || !taskId) return null;
      try {
        const comment = await service.add({ taskId, anchor, body });
        bump(key);
        return comment;
      } catch (cause) {
        setError(describeError(cause, "Could not save the comment."));
        return null;
      }
    },
    [key, service, taskId],
  );

  const update = useCallback(
    async (id: string, change: { body?: string; status?: ReviewComment["status"] }) => {
      if (!service || !taskId) return false;
      try {
        await service.update({ taskId, id, ...change });
        bump(key);
        return true;
      } catch (cause) {
        setError(describeError(cause, "Could not change the comment."));
        return false;
      }
    },
    [key, service, taskId],
  );

  const remove = useCallback(
    async (id: string) => {
      if (!service || !taskId) return false;
      try {
        await service.remove({ taskId, id });
        bump(key);
        return true;
      } catch (cause) {
        setError(describeError(cause, "Could not delete the comment."));
        return false;
      }
    },
    [key, service, taskId],
  );

  const reanchor = useCallback(
    async (id: string) => {
      if (!service || !taskId) return false;
      try {
        await service.reanchor({ taskId, workspacePath: target.workspacePath, id });
        bump(key);
        setError(null);
        return true;
      } catch (cause) {
        setError(describeError(cause, "Could not re-anchor the comment."));
        return false;
      }
    },
    [key, service, target.workspacePath, taskId],
  );

  const send = useCallback(
    async (mode: ReviewSendMode, options?: { commentIds?: readonly string[] }) => {
      if (!service || !taskId) return 0;
      const chosen = selectCommentsToSend(comments, mode, options?.commentIds);
      if (chosen.length === 0) return 0;
      const scope = {
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      };
      const { files, rest } = groupCommentsForDelivery(chosen);
      const failures: string[] = [];
      let delivered = 0;
      const markSent = async (list: readonly ReviewComment[], deliveredTo?: string) => {
        try {
          await service.markSent({ taskId, ids: list.map((comment) => comment.id), ...(deliveredTo ? { deliveredTo } : {}) });
        } catch (cause) {
          logger.warn("[review-comments] marking comments as sent failed", { error: String(cause) });
        }
        delivered += list.length;
      };
      // One review conversation per file: the file's earlier chat when it still takes the message, else a new one.
      for (const file of files) {
        const text = buildReviewFeedbackMessage(file.comments, scope, { reviewTaskId: taskId });
        const earlier = existingReviewChat(comments, file.path);
        let chatId: string | null = null;
        if (earlier) {
          const reused = await sendSteerTextToTaskWithReason({ agentService, scope, taskId: earlier, text, label: "review-chat" });
          if (reused.ok) chatId = earlier;
        }
        if (!chatId) {
          const created = await createReviewChat({ agentService, scope, text, title: reviewChatTitle(file.path) });
          if (created.ok) chatId = created.taskId;
          else failures.push(created.reason);
        }
        if (chatId) await markSent(file.comments, chatId);
      }
      if (rest.length > 0) {
        const sent = await sendSteerTextToTaskWithReason({ agentService, scope, taskId, text: buildReviewFeedbackMessage(rest, scope) });
        if (sent.ok) await markSent(rest);
        else failures.push(sent.reason);
      }
      // Nothing is marked sent before a task accepts the message, so failed comments stay drafts.
      setError(failures.length > 0 ? `${[...new Set(failures)].join(" ")} The comments stay unsent.` : null);
      if (delivered === 0) return 0;
      bump(key);
      return delivered;
    },
    [agentService, comments, key, remoteSessionId, service, target.workspaceIdentity, target.workspacePath, taskId],
  );

  const sendPrompt = useCallback(
    async (text: string, ids: readonly string[]) => {
      if (!service || !taskId) return { ok: false as const, reason: "No task is open." };
      const scope = {
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      };
      const sent = await sendSteerTextToTaskWithReason({ agentService, scope, taskId, text, label: "image-canvas" });
      if (!sent.ok) return sent;
      try {
        await service.markSent({ taskId, ids: [...ids] });
      } catch (cause) {
        logger.warn("[review-comments] marking comments as sent failed", { error: String(cause) });
      }
      bump(key);
      return { ok: true as const };
    },
    [agentService, key, remoteSessionId, service, target.workspaceIdentity, target.workspacePath, taskId],
  );

  return { available, comments, loading, error, add, update, remove, send, reanchor, sendPrompt };
}
