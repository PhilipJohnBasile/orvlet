// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useRef, useState } from "react";
import type { IOrvletTaskService } from "@orvlet/services";
import { nextUnreadMark } from "@/lib/seenAcknowledgement.js";
import { changeTaskReadReceipt } from "@/lib/taskReadReceiptClient.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { logger } from "@/logger.js";
import {
  markTaskQueryCacheScopesStale,
  rollbackTaskQueryCacheUnread,
  setTaskQueryCacheUnreadOverlay,
  useTaskQueryCacheStore,
} from "@/store/taskQueryCacheStore.js";
import { unreadVisitKey, useUnreadVisitStore } from "@/store/unreadVisitStore.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";

function useWindowSeenState(): boolean {
  const read = () =>
    typeof document === "undefined" ||
    (document.hasFocus() && document.visibilityState !== "hidden");
  const [focused, setFocused] = useState(read);
  useEffect(() => {
    const sync = () => setFocused(read());
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return focused;
}

/** True while this task's transcript is scrolled to its latest edge (the timeline's own `data-following`). */
function useTranscriptAtLatestEdge(sessionKey: string | null): boolean {
  const [atEdge, setAtEdge] = useState(true);
  useEffect(() => {
    if (!sessionKey || typeof document === "undefined") return;
    const find = () =>
      [...document.querySelectorAll<HTMLElement>("[data-v4-timeline-scroll]")].find(
        (element) => element.dataset.sessionKey === sessionKey,
      );
    let observed: HTMLElement | undefined;
    const observer = new MutationObserver(() => setAtEdge(observed?.dataset.following !== "false"));
    const attach = () => {
      const element = find();
      if (element === observed) return;
      observer.disconnect();
      observed = element;
      if (element) {
        observer.observe(element, { attributes: true, attributeFilter: ["data-following"] });
        setAtEdge(element.dataset.following !== "false");
      }
    };
    attach();
    const poll = window.setInterval(attach, 500);
    return () => {
      window.clearInterval(poll);
      observer.disconnect();
    };
  }, [sessionKey]);
  return atEdge;
}

/**
 * Result acknowledged by being seen (row 2050): a finished task's unread mark clears only when its chat is the
 * focused visible pane, the result has rendered, the transcript is at its latest edge and the window has focus.
 * An unfocused window keeps it unread (and notifying); a hand-marked unread stays lit until the next visit.
 */
export function useSeenAcknowledgement(input: {
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  paneFocused: boolean;
  resultRendered: boolean;
  taskService: Pick<IOrvletTaskService, "setTaskReadReceipt" | "setTaskUnread">;
}): void {
  const { taskId, workspacePath, workspaceIdentity, paneFocused, resultRendered, taskService } = input;
  const target = taskId
    ? { taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }
    : null;
  const entityKey = target ? buildTaskEntityKey(target) : null;
  const unreadAt = useTaskQueryCacheStore((state) =>
    entityKey ? state.taskMetaByEntityKey[entityKey]?.unreadAt : undefined,
  );
  const overlay = useTaskQueryCacheStore((state) =>
    entityKey ? state.taskUnreadOverlayByEntityKey[entityKey] : undefined,
  );
  const windowSeen = useWindowSeenState();
  const sessionKey = taskId;
  const atLatestEdge = useTranscriptAtLatestEdge(sessionKey);
  const visitKey = taskId ? unreadVisitKey(workspaceIdentity?.trim() || workspacePath, taskId) : null;
  const hand = useUnreadVisitStore((state) => (visitKey ? state.byTask[visitKey] : undefined));
  const visible = paneFocused && windowSeen;
  const inFlight = useRef(false);
  const effectiveUnreadAt = typeof overlay === "number" ? overlay : unreadAt;

  useEffect(() => {
    if (!visitKey || visible) return;
    useUnreadVisitStore.getState().endVisit(visitKey);
  }, [visible, visitKey]);
  // Leaving the task (its pane unmounts or shows another task) also ends the visit.
  useEffect(() => {
    if (!visitKey) return;
    return () => useUnreadVisitStore.getState().endVisit(visitKey);
  }, [visitKey]);

  useEffect(() => {
    if (!target || !visitKey || typeof effectiveUnreadAt !== "number" || inFlight.current) return;
    const next = nextUnreadMark(
      { unreadAt: effectiveUnreadAt, handMarked: Boolean(hand), visitEndedSinceMark: Boolean(hand?.visitEnded) },
      {
        chatFocusedAndVisible: paneFocused && document.visibilityState !== "hidden",
        resultRowRendered: resultRendered,
        atLatestEdge,
        windowFocused: windowSeen,
      },
    );
    if (next !== null) return;
    inFlight.current = true;
    const previousUnreadAt = unreadAt;
    setTaskQueryCacheUnreadOverlay(target, undefined);
    useUnreadVisitStore.getState().forget(visitKey);
    const cached = entityKey ? useTaskQueryCacheStore.getState().taskMetaByEntityKey[entityKey] : undefined;
    // The change carries the read-receipt revision this window saw (ledger row 1840).
    void changeTaskReadReceipt(
      taskService,
      { ...target, unreadAt: effectiveUnreadAt, ...(cached?.readRevision ? { readRevision: cached.readRevision } : {}) },
      true,
      effectiveUnreadAt,
    )
      .then(bumpTaskListMembershipVersion)
      .catch((error: unknown) => {
        rollbackTaskQueryCacheUnread(target, previousUnreadAt);
        markTaskQueryCacheScopesStale([target]);
        bumpTaskListMembershipVersion();
        logger.warn("[seen-ack] clearing the unread mark failed", {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight.current = false;
      });
  }, [atLatestEdge, effectiveUnreadAt, hand, paneFocused, resultRendered, taskService, taskId, unreadAt, visitKey, windowSeen]);
}
