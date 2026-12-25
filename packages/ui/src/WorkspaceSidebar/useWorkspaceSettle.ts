// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Settled shelf of worktree workspaces in the sidebar (specs/worktrees.md, "Settled shelf"): gathers the
// activity facts (agent turns, the worktree's HEAD, pull request watches), derives each worktree project's
// live or settled state on a 30 second clock, and shows the first-move notice. The rule itself is pure
// (`@orvlet/shared/workspace-settle`); the facts live in the workspace settle store.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IGitService } from "@orvlet/services";
import { resolvePullRequestWatchWorkspaceKey } from "@orvlet/shared";
import {
  SETTLE_CLOCK_MS,
  decideSettle,
  formatFirstSettleNotice,
  reviewFactFromWatches,
  type SettleDecision,
  type SettleIdleDays,
} from "@orvlet/shared/workspace-settle";
import { toast } from "@/components/ui/toast.js";
import { worktreeProjectKey, type ArrangedProjectTab, type WorktreeProjectTabLike } from "@/git-action-menu/worktreeProjectModel.js";
import { isAnyProjectTaskRunning } from "@/git-action-menu/useWorkspaceTaskRunning.js";
import { usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";
import { useWorkspaceSettleStore } from "@/store/workspaceSettleStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { logger } from "@/logger.js";
import { useBackgroundActivity, useBackgroundTicker } from "@/hooks/useBackgroundActivity.js";

const projectKeyOf = (scope: { workspacePath: string; workspaceIdentity?: string }) => scope.workspaceIdentity?.trim() || scope.workspacePath;

export interface WorkspaceSettleView {
  /** Per worktree project key: its shelf decision. Projects that are not worktrees are absent. */
  decisions: ReadonlyMap<string, SettleDecision>;
  now: number;
}

/**
 * `entries` are the sidebar's arranged project tabs; only worktree projects (nested under an open parent) are
 * ever shelved. `idleDays` is the Settings → Git choice.
 */
export function useWorkspaceSettle(params: {
  entries: ReadonlyArray<ArrangedProjectTab<WorktreeProjectTabLike>>;
  idleDays: SettleIdleDays;
  gitService: Pick<IGitService, "listWorktrees"> | null | undefined;
  label: (entry: ArrangedProjectTab<WorktreeProjectTabLike>) => string;
}): WorkspaceSettleView {
  const { entries, idleDays, gitService, label } = params;
  const records = useWorkspaceSettleStore((state) => state.records);
  const watches = usePullRequestWatchStore((state) => state.watches);
  const [now, setNow] = useState(() => Date.now());
  const [sessionTick, setSessionTick] = useState(0);
  // The background activity profile sets the cadence of the local HEAD lookup and pauses it (specs/background-activity.md).
  const background = useBackgroundActivity();
  const headPollMs = background.refreshMs === null ? null : Math.max(SETTLE_CLOCK_MS, background.refreshMs);

  const worktrees = useMemo(
    () => entries.filter((entry) => entry.worktree).map((entry) => ({ key: worktreeProjectKey(entry.tab), entry })),
    [entries],
  );
  const signature = worktrees.map((item) => item.key).join("\0");

  // The 30 second clock re-derives the shelf, so a workspace that crosses its idle limit moves by itself.
  // It runs on the shared ticker: stopped while the window is hidden or background activity is paused,
  // and it re-derives at once when it resumes.
  useBackgroundTicker(() => setNow(Date.now()), SETTLE_CLOCK_MS);

  // Agent turns: any running task of a worktree project is activity; a project seen for the first time is backfilled
  // from its newest task so an old workspace is not shelved or kept by accident of when it was first opened.
  useEffect(() => {
    const observe = () => {
      setSessionTick((tick) => tick + 1);
      const scopes = listLiveSessionsIndexes();
      for (const { key, entry } of worktrees) {
        const project = { workspacePath: entry.tab.workspacePath, ...(entry.tab.workspaceIdentity ? { workspaceIdentity: entry.tab.workspaceIdentity } : {}) };
        const store = useWorkspaceSettleStore.getState();
        if (isAnyProjectTaskRunning(scopes, project)) store.recordActivity(key);
        if (store.records[key]?.lastActiveAt === undefined) {
          const newest = scopes
            .filter((scope) => projectKeyOf(scope) === key)
            .flatMap((scope) => scope.sessions.map((session) => session.lastActivityAt))
            .reduce<number | undefined>((latest, at) => (typeof at === "number" && (latest === undefined || at > latest) ? at : latest), undefined);
          store.backfillActivity(key, newest ?? Date.now());
        }
      }
    };
    observe();
    return observeAllSessionsIndexes(observe);
  }, [signature, worktrees]);

  // HEAD moves (commit, pull, checkout) are activity: the Host's worktree list carries each HEAD. The lookup runs on
  // the shared ticker at max(settle clock, refresh): at once when it starts, then on each tick, never while the
  // window is hidden or background activity is paused, and once more when it resumes. A result that arrives
  // after the worktree set or the Git service changed is ignored.
  const headGeneration = useRef(0);
  useEffect(() => {
    headGeneration.current += 1;
  }, [gitService, signature]);
  const pollHeads = useCallback(() => {
    if (!gitService) return;
    const generation = headGeneration.current;
    for (const { key, entry } of worktrees) {
      void gitService
        .listWorktrees({ workspacePath: entry.tab.workspacePath, includeDirtyState: false })
        .then((list) => {
          const head = list.worktrees.find((item) => item.isCurrent)?.head;
          if (generation === headGeneration.current && head) useWorkspaceSettleStore.getState().observeHead(key, head);
        })
        .catch((error: unknown) => logger.debug("[WorkspaceSettle] HEAD lookup failed", { error: error instanceof Error ? error.message : String(error) }));
    }
  }, [gitService, worktrees]);
  useBackgroundTicker(pollHeads, gitService && worktrees.length > 0 ? headPollMs : null, {
    leading: true,
    restartKey: signature,
  });

  // Pull requests: the watches of the workspace's tasks say whether its pull request ended.
  useEffect(() => {
    for (const { key, entry } of worktrees) {
      const workspaceKey = resolvePullRequestWatchWorkspaceKey({
        workspacePath: entry.tab.workspacePath,
        ...(entry.tab.workspaceIdentity ? { workspaceIdentity: entry.tab.workspaceIdentity } : {}),
      });
      const own = Object.values(watches).filter((view) => view.workspaceKey === workspaceKey);
      // No watch is not "no pull request": a watch that is not loaded yet or was removed must not forget an ended one.
      const fact = reviewFactFromWatches(own);
      if (fact) useWorkspaceSettleStore.getState().setReview(key, fact);
    }
  }, [signature, watches, worktrees]);

  const decisions = useMemo(() => {
    const scopes = listLiveSessionsIndexes();
    const map = new Map<string, SettleDecision>();
    for (const { key, entry } of worktrees) {
      const project = { workspacePath: entry.tab.workspacePath, ...(entry.tab.workspaceIdentity ? { workspaceIdentity: entry.tab.workspaceIdentity } : {}) };
      map.set(
        key,
        decideSettle({
          record: records[key],
          idleDays,
          now,
          permanent: entry.worktree?.info.permanent === true,
          running: isAnyProjectTaskRunning(scopes, project),
        }),
      );
    }
    return map;
    // sessionTick re-reads the live sessions when a task starts or ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idleDays, now, records, sessionTick, worktrees]);

  // The first time a workspace moves to the shelf by itself, say why and that nothing was deleted.
  useEffect(() => {
    const store = useWorkspaceSettleStore.getState();
    if (store.noticeShown) return;
    for (const { key, entry } of worktrees) {
      const decision = decisions.get(key);
      if (decision?.settled && decision.reason && decision.reason !== "manual") {
        store.markNoticeShown();
        toast(formatFirstSettleNotice(label(entry), decision.reason, idleDays), { dedupeKey: "workspace-settled-first-move" });
        return;
      }
    }
  }, [decisions, idleDays, label, worktrees]);

  return { decisions, now };
}
