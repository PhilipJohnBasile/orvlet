/* oxlint-disable eslint(max-lines) -- One owner for the watch lifecycle: lease, poll, react, merge offer; splitting it would split the single serialization queue. */
// Host-owned pull request watch (specs/pull-request-watch.md). Polls leased watches at the
// user-visible interval, reacts with at most one follow-up per watch per tick, and never merges
// without a per-merge confirmation.
import { createHash, randomUUID } from "node:crypto";
import { Emitter } from "@orvlet/rpc";
import {
  capturePullRequestSnoozeBaseline,
  clampPullRequestWatchSettings,
  derivePullRequestWatchStatus,
  emptyPullRequestWatchSignals,
  evaluateExactHeadMergeReadiness,
  isRemoteWorkspaceIdentity,
  resolvePullRequestWatchWorkspaceKey,
  type GitHubCheck,
  type GitHubError,
  type GitHubFailedRunLogRequest,
  type GitHubMergePullRequestRequest,
  type GitHubPullRequestDetails,
  type GitHubPullRequestNumberRequest,
  type GitHubRequest,
  type GitHubResult,
  type GitHubReviewComment,
  type GitHubStatus,
  type PullRequestWatchChangeEvent,
  type PullRequestWatchFacts,
  type PullRequestWatchAutoArchive,
  type PullRequestWatchRecord,
  type PullRequestWatchResult,
  type PullRequestWatchSettings,
  type PullRequestWatchTaskRef,
  type PullRequestWatchView,
} from "@orvlet/shared";
import type { IPullRequestWatchService } from "#src/pull-request-watch/pullRequestWatch.js";
import type { MilestoneWatchWakeReason } from "@orvlet/shared/mcp-events-publisher";
import type { ReportMcpTaskTransition } from "../mcp-events/projectMilestones.js";
import {
  evaluateWatch,
  recordFollowUpSent,
  type FollowUpCandidate,
} from "#src/pull-request-watch/pullRequestWatchEvaluator.js";
import {
  failingRunIds,
  formatCiFollowUp,
  formatConflictFollowUp,
  formatReviewFollowUp,
  type FailedRunLog,
} from "#src/pull-request-watch/pullRequestWatchMessages.js";
import { createPullRequestWatchEventBridge } from "#src/pull-request-watch/pullRequestWatchEventBridge.js";
import type { GitHubPullRequestEventsClient } from "#src/git/githubPullRequestEvents.js";
import type { PullRequestWatchStore } from "#src/pull-request-watch/pullRequestWatchStore.js";

export interface PullRequestWatchGitHubPort {
  /** Host-only credential lookup used to attach optional GitHub SSE subscriptions. */
  authentication?: {
    readToken(host: string): Promise<string | null>;
  };
  getStatus(request: GitHubRequest): Promise<GitHubResult<GitHubStatus>>;
  getPullRequestDetails(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubPullRequestDetails>>;
  getChecks(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubCheck[]>>;
  getReviewComments(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubReviewComment[]>>;
  /** Plain conversation comments; read only while a task is snoozed on this pull request (row 3075). */
  getConversationCommentIds?(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<number[]>>;
  getFailedRunLog(request: GitHubFailedRunLogRequest): Promise<GitHubResult<string>>;
  mergePullRequest(request: GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number }>>;
}

/** idle: may receive a follow-up; busy: running or waiting for the user; unknown: not observed yet. */
export type PullRequestWatchTaskActivity = "idle" | "busy" | "unknown";

export interface PullRequestWatchTaskPort {
  getActivity(ref: PullRequestWatchTaskRef): Promise<PullRequestWatchTaskActivity>;
  /** Resumes the task and submits a turn through the runtime's normal command admission. */
  sendFollowUp(ref: PullRequestWatchTaskRef, input: { traceId: string; content: string }): Promise<void>;
  /** Called after each tick with the workspaces that still have active watches. */
  retainWorkspaces?(refs: Array<{ workspacePath: string; workspaceIdentity?: string }>): void;
}

export interface PullRequestWatchTimer {
  cancel(): void;
}

export interface PullRequestWatchServiceOptions {
  store: PullRequestWatchStore;
  github: PullRequestWatchGitHubPort;
  tasks: PullRequestWatchTaskPort;
  reportMcpTransition?: ReportMcpTaskTransition;
  hostId?: string;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => PullRequestWatchTimer;
  /** Optional override for GitHub SSE event subscriptions (tests and custom transports). */
  eventsClient?: GitHubPullRequestEventsClient;
  /** Debounce window in milliseconds for coalescing incoming SSE wakeups (default 500 ms). */
  eventDebounceMs?: number;
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

/** What `adoptLinkedPullRequests` did (specs/session-pull-request-links.md, "Auto-archive"). */
export type PullRequestAdoptOutcome =
  | "watching"
  | "setting-off"
  | "already-watched"
  | "remote"
  | "repository-mismatch"
  | "unavailable";

export interface PullRequestWatchServiceHandle extends IPullRequestWatchService {
  /**
   * Host-internal: a task created pull requests with `gh pr create`. With **Auto-archive after PR merge
   * or close** on, the task's newest pull request in the workspace's own repository gets a status-only
   * watch (no reactions, no auto-merge) whose end archives the task like any watched pull request.
   */
  adoptLinkedPullRequests(event: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    links: ReadonlyArray<{ host: string; owner: string; repo: string; number: number }>;
  }): Promise<PullRequestAdoptOutcome>;
  /** Runs one polling pass now (tests and the Host's first tick). */
  tick(): Promise<void>;
  dispose(): void;
}

interface CachedFacts {
  facts: PullRequestWatchFacts;
  testedHeadSha: string | null;
}

function defaultTimer(callback: () => void, delayMs: number): PullRequestWatchTimer {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

function failure<T>(message: string, code: GitHubError["code"] = "failed"): PullRequestWatchResult<T> {
  return { ok: false, error: { code, message } };
}

function traceIdFor(record: PullRequestWatchRecord, signature: string): string {
  const digest = createHash("sha256").update(signature).digest("hex").slice(0, 16);
  return `prwatch:${record.watchId}:${digest}`;
}

function isActive(record: PullRequestWatchRecord): boolean {
  return !record.paused;
}

/**
 * The auto-archive option after the user toggles it (specs/task-quick-actions.md §2). Turning it on
 * for a PR that already ended makes it pending; turning it off drops a pending state.
 */
export function resolveAutoArchiveToggle(
  record: Pick<PullRequestWatchRecord, "autoArchive" | "paused">,
  enabled: boolean,
  at: number,
): PullRequestWatchAutoArchive {
  if (!enabled) {
    const { state, ...rest } = record.autoArchive ?? { enabled: false };
    return state === "pending" ? { ...rest, enabled: false } : { ...record.autoArchive, enabled: false };
  }
  const ended = record.paused?.reason === "merged" || record.paused?.reason === "closed";
  if (ended && !record.autoArchive?.state) return { enabled: true, state: "pending", at };
  return { ...record.autoArchive, enabled: true };
}

export function createPullRequestWatchService(
  options: PullRequestWatchServiceOptions,
): PullRequestWatchServiceHandle {
  const hostId = options.hostId ?? randomUUID();
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? defaultTimer;
  const { store, github, tasks, logger } = options;
  const emitter = new Emitter<PullRequestWatchChangeEvent>();
  const factsById = new Map<string, CachedFacts>();
  let timer: PullRequestWatchTimer | null = null;
  let disposed = false;
  // Every poll, merge and change runs on this queue, so one Host never evaluates a watch twice at once.
  let queue: Promise<unknown> = Promise.resolve();
  const eventBridge = createPullRequestWatchEventBridge({
    ...(github.authentication
      ? { readToken: (host: string) => github.authentication!.readToken(host) }
      : {}),
    ...(options.eventsClient ? { client: options.eventsClient } : {}),
    ...(options.eventDebounceMs !== undefined ? { debounceMs: options.eventDebounceMs } : {}),
    setTimer,
    ...(logger ? { logger } : {}),
    onWakeWatch: (watchId) => requestEventPoll(watchId),
  });

  function syncEvents(watches: readonly PullRequestWatchRecord[]): void {
    if (disposed) return;
    eventBridge.sync(watches, (record) => ownsLease(record, now()));
  }

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation, operation);
    queue = next.catch(() => {});
    return next;
  }

  function leaseMs(settings: PullRequestWatchSettings): number {
    return settings.pollIntervalSeconds * 3 * 1000;
  }

  function ownsLease(record: PullRequestWatchRecord, at: number): boolean {
    return record.lease?.hostId === hostId && record.lease.expiresAt > at;
  }

  function toView(record: PullRequestWatchRecord): PullRequestWatchView {
    const { lease: _lease, ...rest } = record;
    const facts = factsById.get(record.watchId)?.facts ?? null;
    return {
      ...rest,
      facts,
      status: derivePullRequestWatchStatus(facts),
      ownedByThisHost: ownsLease(record, now()),
      leaseHeldElsewhere:
        record.lease !== undefined && record.lease.hostId !== hostId && record.lease.expiresAt > now(),
    };
  }

  function emit(event: PullRequestWatchChangeEvent): void {
    if (!disposed) emitter.fire(event);
  }

  async function reportWake(record: PullRequestWatchRecord, reason: MilestoneWatchWakeReason, at: number, occurrence = String(at)) {
    if (!options.reportMcpTransition || disposed || !ownsLease(record, now()) ||
        record.workspaceKey !== resolvePullRequestWatchWorkspaceKey(record) ||
        (record.workspaceIdentity && isRemoteWorkspaceIdentity(record.workspaceIdentity))) return;
    const { workspacePath, workspaceIdentity, taskId, watchId, number } = record;
    await options.reportMcpTransition({ taskId, workspacePath, workspaceIdentity }, { watchId, number, reason, occurrence, at });
  }

  function scheduleNext(settings: PullRequestWatchSettings, hasActive: boolean): void {
    timer?.cancel();
    timer = null;
    if (disposed || !hasActive) return;
    timer = setTimer(() => {
      timer = null;
      void api.tick();
    }, settings.pollIntervalSeconds * 1000);
  }

  async function readFacts(record: PullRequestWatchRecord): Promise<
    | { ok: true; facts: PullRequestWatchFacts; comments: GitHubReviewComment[] }
    | { ok: false; message: string }
  > {
    const request = {
      workspacePath: record.workspacePath,
      ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
      number: record.number,
    };
    const details = await github.getPullRequestDetails(request);
    if (!details.ok) return { ok: false, message: details.error.message };
    const checks = await github.getChecks(request);
    if (!checks.ok) return { ok: false, message: checks.error.message };
    let comments: GitHubReviewComment[] = [];
    if (record.reactions.addressReviewComments) {
      const result = await github.getReviewComments(request);
      if (!result.ok) return { ok: false, message: result.error.message };
      comments = result.value;
    }
    let conversationCommentIds: number[] | undefined;
    if (record.snooze?.state === "snoozed" && github.getConversationCommentIds) {
      const result = await github.getConversationCommentIds(request);
      if (result.ok) conversationCommentIds = result.value;
    }
    return {
      ok: true,
      comments,
      facts: {
        state: details.value.state,
        isDraft: details.value.isDraft,
        headSha: details.value.headSha,
        baseSha: details.value.baseSha,
        reviewDecision: details.value.reviewDecision,
        mergeable: details.value.mergeable,
        mergeStateStatus: details.value.mergeStateStatus,
        checks: checks.value,
        reviewCommentIds: comments.map((comment) => comment.id),
        ...(conversationCommentIds ? { conversationCommentIds } : {}),
        fetchedAt: now(),
      },
    };
  }

  async function buildContent(
    record: PullRequestWatchRecord,
    candidate: FollowUpCandidate,
    facts: PullRequestWatchFacts,
  ): Promise<string> {
    if (candidate.kind === "conflict") return formatConflictFollowUp(record);
    if (candidate.kind === "review") return formatReviewFollowUp(record, candidate.reviewBatch ?? []);
    const logs: FailedRunLog[] = [];
    for (const runId of failingRunIds(facts.checks)) {
      const result = await github.getFailedRunLog({
        workspacePath: record.workspacePath,
        ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
        runId,
      });
      logs.push(result.ok ? { runId, text: result.value } : { runId, text: null, unavailable: result.error.message });
    }
    return formatCiFollowUp(record, facts.checks, logs);
  }

  /** Writes a change to one record if it still exists and this Host may write it. */
  async function commit(
    watchId: string,
    change: (record: PullRequestWatchRecord) => PullRequestWatchRecord | null,
  ): Promise<PullRequestWatchRecord | null> {
    return await store.mutate((state) => {
      const index = state.watches.findIndex((watch) => watch.watchId === watchId);
      if (index < 0) return null;
      const next = change(state.watches[index]!);
      if (!next) return null;
      state.watches[index] = next;
      return next;
    });
  }

  async function pause(watchId: string, message: string): Promise<PullRequestWatchRecord | null> {
    const at = now();
    return await commit(watchId, (record) => ({
      ...record,
      paused: { reason: "error", message, at },
      lastError: message,
      updatedAt: at,
    }));
  }

  async function pollOne(watchId: string, force: boolean): Promise<PullRequestWatchRecord | null> {
    const state = await store.read();
    const record = state.watches.find((watch) => watch.watchId === watchId);
    if (!record || record.paused) return record ?? null;
    if (!force && !ownsLease(record, now())) return record;

    const read = await readFacts(record);
    if (!read.ok) {
      factsById.delete(watchId);
      eventBridge.stopWatch(watchId);
      logger?.warn("pull request watch poll failed", { watchId, number: record.number });
      const paused = await pause(watchId, read.message);
      if (paused?.paused) await reportWake(paused, "error", paused.paused.at);
      if (paused) emit({ watchId, watch: toView(paused) });
      return paused;
    }
    const testedHeadSha =
      read.facts.checks.length > 0 && read.facts.checks.every((check) => check.state === "pass" || check.state === "skipping")
        ? read.facts.headSha
        : null;
    factsById.set(watchId, { facts: read.facts, testedHeadSha });

    // Phase 1: evaluate against the latest record under the lock; persist clears, pauses and offers.
    const evaluated = await store.mutate((current) => {
      const index = current.watches.findIndex((watch) => watch.watchId === watchId);
      const latest = index >= 0 ? current.watches[index]! : null;
      // A Host whose lease another Host took while it was reading GitHub writes nothing.
      if (!latest || latest.paused || latest.lease?.hostId !== hostId) return null;
      const result = evaluateWatch({
        record: latest,
        facts: read.facts,
        comments: read.comments,
        settings: current.settings,
        now: now(),
      });
      current.watches[index] = { ...result.record, updatedAt: now() };
      return { ...result, record: current.watches[index]! };
    });
    if (!evaluated) return null;
    for (const kind of evaluated.exhausted) {
      logger?.info("pull request watch stopped a signal after the attempt limit", { watchId, kind });
      emit({ watchId, watch: toView(evaluated.record), exhausted: kind });
    }
    const candidate = evaluated.candidate;
    if (!candidate || evaluated.record.paused) {
      const { paused, snooze } = evaluated.record;
      if (paused) {
        eventBridge.stopWatch(watchId);
        if (paused.reason !== "user") await reportWake(evaluated.record, paused.reason, paused.at);
        else if (snooze?.state === "woke") await reportWake(evaluated.record, "snooze", paused.at);
      }
      emit({ watchId, watch: toView(evaluated.record) });
      return evaluated.record;
    }

    // Phase 2: only an idle task receives the follow-up; otherwise the next tick evaluates again.
    const ref = {
      workspacePath: record.workspacePath,
      ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
      taskId: record.taskId,
    };
    const activity = await tasks.getActivity(ref);
    if (activity !== "idle") {
      emit({ watchId, watch: toView(evaluated.record) });
      return evaluated.record;
    }
    const content = await buildContent(evaluated.record, candidate, read.facts);
    // The activity check and the log read take time: the user may have turned watching off, another
    // Host may have taken the lease, or the signature may have been sent meanwhile. Only the lease
    // holder sends, and only a signature that is still unsent (stale-run defense).
    const current = (await store.read()).watches.find((watch) => watch.watchId === watchId);
    if (
      !current ||
      current.paused ||
      current.lease?.hostId !== hostId ||
      current.signals[candidate.kind].sentSignatures.includes(candidate.signature)
    ) {
      return current ?? null;
    }
    try {
      await tasks.sendFollowUp(ref, { traceId: traceIdFor(evaluated.record, candidate.signature), content });
    } catch (error) {
      const message = `Could not send the follow-up to the task: ${error instanceof Error ? error.message : String(error)}`;
      eventBridge.stopWatch(watchId);
      const paused = await pause(watchId, message);
      if (paused) emit({ watchId, watch: toView(paused) });
      return paused;
    }

    // Phase 3: record the accepted follow-up (dedupe, attempts, review cursor).
    let recorded = false;
    const sent = await commit(watchId, (latest) => {
      if (latest.signals[candidate.kind].sentSignatures.includes(candidate.signature)) return latest;
      recorded = true;
      return recordFollowUpSent(latest, candidate, now());
    });
    if (sent) {
      if (recorded && sent.lastFollowUp) await reportWake(sent, candidate.kind, sent.lastFollowUp.at, candidate.signature);
      logger?.info("pull request watch sent a follow-up", { watchId, kind: candidate.kind });
      emit({ watchId, watch: toView(sent), followUp: candidate.kind });
    }
    return sent;
  }

  async function claimLeases(): Promise<{ settings: PullRequestWatchSettings; owned: string[]; active: PullRequestWatchRecord[] }> {
    return await store.mutate((state) => {
      const at = now();
      const owned: string[] = [];
      for (const record of state.watches) {
        if (!isActive(record)) continue;
        if (!record.lease || record.lease.expiresAt <= at || record.lease.hostId === hostId) {
          record.lease = { hostId, expiresAt: at + leaseMs(state.settings) };
          owned.push(record.watchId);
        }
      }
      return { settings: state.settings, owned, active: state.watches.filter(isActive) };
    });
  }

  function watchKey(ref: PullRequestWatchTaskRef): { workspaceKey: string; taskId: string } {
    return { workspaceKey: resolvePullRequestWatchWorkspaceKey(ref), taskId: ref.taskId };
  }

  async function withRecord(
    watchId: string,
    operation: (record: PullRequestWatchRecord) => Promise<PullRequestWatchResult<PullRequestWatchView>>,
  ): Promise<PullRequestWatchResult<PullRequestWatchView>> {
    const record = (await store.read()).watches.find((watch) => watch.watchId === watchId);
    if (!record) return failure("This pull request is no longer watched.", "not-found");
    return await operation(record);
  }

  function requestPoll(watchId: string): void {
    void serialize(() => pollOne(watchId, true)).catch((error: unknown) => {
      logger?.warn("pull request watch check failed", {
        watchId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  function requestEventPoll(watchId: string): void {
    void serialize(() => pollOne(watchId, false)).catch((error: unknown) => {
      logger?.warn("pull request watch event refresh failed", {
        watchId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  const api: PullRequestWatchServiceHandle = {
    onDidChangeWatch: emitter.event,

    async tick() {
      await serialize(async () => {
        if (disposed) return;
        const { owned, active } = await claimLeases();
        syncEvents(active);
        for (const watchId of owned) {
          if (disposed) return;
          await pollOne(watchId, false);
        }
        const latest = await store.read();
        const latestActive = latest.watches.filter(isActive);
        syncEvents(latestActive);
        tasks.retainWorkspaces?.(
          latestActive.map((record) => ({
            workspacePath: record.workspacePath,
            ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
          })),
        );
        scheduleNext(latest.settings, latestActive.length > 0);
      });
    },

    async getSettings() {
      return (await store.read()).settings;
    },

    async updateSettings(patch) {
      const settings = await store.mutate((state) => {
        state.settings = clampPullRequestWatchSettings({ ...state.settings, ...patch });
        return state.settings;
      });
      const active = (await store.read()).watches.some(isActive);
      scheduleNext(settings, active);
      return settings;
    },

    async listWatches(scope) {
      const key = scope ? resolvePullRequestWatchWorkspaceKey(scope) : null;
      const { watches } = await store.read();
      return watches.filter((watch) => key === null || watch.workspaceKey === key).map(toView);
    },

    async getWatch(ref) {
      const { workspaceKey, taskId } = watchKey(ref);
      const record = (await store.read()).watches.find(
        (watch) => watch.workspaceKey === workspaceKey && watch.taskId === taskId,
      );
      return record ? toView(record) : null;
    },

    async setWatch(request) {
      if (request.workspaceIdentity && isRemoteWorkspaceIdentity(request.workspaceIdentity)) {
        return failure("Watching is available for local projects.");
      }
      const number = Math.trunc(request.number);
      if (!(number > 0)) return failure("Invalid pull request number.");
      const workspace = {
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      };
      const status = await github.getStatus(workspace);
      if (!status.ok) return status;
      const repository = status.value.repository;
      if (!repository) return failure("This repository has no GitHub remote.", "no-remote");
      const details = await github.getPullRequestDetails({ ...workspace, number });
      if (!details.ok) return details;
      if (details.value.state !== "open") return failure(`Pull request #${number} is not open.`);
      const { workspaceKey, taskId } = watchKey(request);
      const at = now();
      const outcome = await store.mutate((state) => {
        const conflict = state.watches.find(
          (watch) =>
            watch.number === number &&
            watch.repository.host === repository.host &&
            watch.repository.owner === repository.owner &&
            watch.repository.repo === repository.repo &&
            !(watch.workspaceKey === workspaceKey && watch.taskId === taskId),
        );
        if (conflict) {
          return { kind: "conflict" as const, message: `Pull request #${number} is already watched by another task.` };
        }
        const index = state.watches.findIndex(
          (watch) => watch.workspaceKey === workspaceKey && watch.taskId === taskId,
        );
        const base: PullRequestWatchRecord =
          index >= 0 && state.watches[index]!.number === number
            ? state.watches[index]!
            : {
                watchId: randomUUID(),
                taskId,
                ...workspace,
                workspaceKey,
                repository: { host: repository.host, owner: repository.owner, repo: repository.repo },
                number,
                url: details.value.url,
                title: details.value.title,
                headRefName: details.value.headRefName,
                baseRefName: details.value.baseRefName,
                reactions: request.reactions,
                autoMerge: request.autoMerge,
                signals: emptyPullRequestWatchSignals(),
                reviewCursor: 0,
                createdAt: at,
                updatedAt: at,
              };
        const next: PullRequestWatchRecord = {
          ...base,
          title: details.value.title,
          url: details.value.url,
          reactions: { ...request.reactions },
          autoMerge: { ...request.autoMerge },
          autoArchive: {
            ...base.autoArchive,
            enabled: request.autoArchive ?? base.autoArchive?.enabled ?? state.settings.autoArchiveOnPrEnd,
          },
          lease: { hostId, expiresAt: at + leaseMs(state.settings) },
          updatedAt: at,
        };
        if (!next.autoMerge.enabled) delete next.mergeOffer;
        if (index >= 0) state.watches[index] = next;
        else state.watches.push(next);
        return { kind: "saved" as const, record: next, settings: state.settings, active: state.watches.filter(isActive) };
      });
      if (outcome.kind === "conflict") return failure(outcome.message);
      emit({ watchId: outcome.record.watchId, watch: toView(outcome.record) });
      scheduleNext(outcome.settings, true);
      syncEvents(outcome.active);
      requestPoll(outcome.record.watchId);
      return { ok: true, value: toView(outcome.record) };
    },

    updateWatch: (request) =>
      withRecord(request.watchId, async () => {
        const next = await commit(request.watchId, (record) => {
          const updated: PullRequestWatchRecord = {
            ...record,
            ...(request.reactions ? { reactions: { ...request.reactions } } : {}),
            ...(request.autoMerge ? { autoMerge: { ...request.autoMerge } } : {}),
            ...(request.autoArchive !== undefined
              ? { autoArchive: resolveAutoArchiveToggle(record, request.autoArchive, now()) }
              : {}),
            updatedAt: now(),
          };
          if (!updated.autoMerge.enabled) delete updated.mergeOffer;
          return updated;
        });
        if (!next) return failure("This pull request is no longer watched.", "not-found");
        emit({ watchId: next.watchId, watch: toView(next) });
        return { ok: true, value: toView(next) };
      }),

    async claimAutoArchive({ watchId }) {
      const claimed = await commit(watchId, (record) =>
        record.autoArchive?.enabled && record.autoArchive.state === "pending"
          ? { ...record, autoArchive: { ...record.autoArchive, state: "claimed", at: now() } }
          : null,
      );
      if (claimed) emit({ watchId, watch: toView(claimed) });
      return { claimed: claimed !== null };
    },

    async reportAutoArchive({ watchId, outcome }) {
      const next = await commit(watchId, (record) =>
        record.autoArchive?.state === "claimed"
          ? { ...record, autoArchive: { ...record.autoArchive, state: "done", outcome, at: now() } }
          : null,
      );
      if (next) emit({ watchId, watch: toView(next) });
    },

    async removeWatch({ watchId }) {
      eventBridge.stopWatch(watchId);
      await store.mutate((state) => {
        state.watches = state.watches.filter((watch) => watch.watchId !== watchId);
      });
      factsById.delete(watchId);
      emit({ watchId, watch: null });
    },

    snoozeWatch: ({ watchId }) =>
      withRecord(watchId, async (record) => {
        if (record.paused) return failure("Resume watching before snoozing.");
        if (record.snooze?.state === "snoozed") return { ok: true, value: toView(record) };
        // The baseline is the pull request as the Host last read it; read it now when it has not yet.
        if (!factsById.get(watchId)) await serialize(() => pollOne(watchId, true));
        const facts = factsById.get(watchId)?.facts ?? null;
        const baseline = capturePullRequestSnoozeBaseline(facts);
        if (baseline && github.getConversationCommentIds) {
          // Plain conversation comments are a wake source: remember the ones that already exist.
          const conversation = await github.getConversationCommentIds({
            workspacePath: record.workspacePath,
            ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
            number: record.number,
          });
          if (conversation.ok) baseline.conversationCommentIds = conversation.value.slice(-500);
        }
        if (!baseline) return failure("Orvlet could not read the pull request yet, so it cannot tell what changes. Check it first.");
        if (baseline.state !== "open") return failure("The pull request has already ended, so there is nothing to wait for.");
        const next = await commit(watchId, (latest) =>
          latest.paused ? null : { ...latest, snooze: { state: "snoozed", at: now(), baseline }, updatedAt: now() },
        );
        if (!next) return failure("This pull request is no longer watched or is paused.", "not-found");
        emit({ watchId, watch: toView(next) });
        return { ok: true, value: toView(next) };
      }),

    clearSnooze: ({ watchId }) =>
      withRecord(watchId, async () => {
        const next = await commit(watchId, (latest) => {
          if (!latest.snooze) return latest;
          const { snooze: _snooze, ...rest } = latest;
          return { ...rest, updatedAt: now() };
        });
        if (!next) return failure("This pull request is no longer watched.", "not-found");
        emit({ watchId, watch: toView(next) });
        return { ok: true, value: toView(next) };
      }),

    resumeWatch: ({ watchId }) =>
      withRecord(watchId, async () => {
        const at = now();
        const next = await store.mutate((state) => {
          const record = state.watches.find((watch) => watch.watchId === watchId);
          if (!record) return null;
          delete record.paused;
          delete record.lastError;
          if (record.snooze?.state === "woke") delete record.snooze;
          record.lease = { hostId, expiresAt: at + leaseMs(state.settings) };
          record.updatedAt = at;
          return { record: { ...record }, settings: state.settings, active: state.watches.filter(isActive) };
        });
        if (!next) return failure("This pull request is no longer watched.", "not-found");
        emit({ watchId, watch: toView(next.record) });
        scheduleNext(next.settings, true);
        syncEvents(next.active);
        const polled = await serialize(() => pollOne(watchId, true));
        return { ok: true, value: toView(polled ?? next.record) };
      }),

    resetAttempts: ({ watchId }) =>
      withRecord(watchId, async () => {
        const next = await commit(watchId, (record) => ({
          ...record,
          signals: {
            ci: { ...record.signals.ci, attempts: 0, exhausted: false },
            conflict: { ...record.signals.conflict, attempts: 0, exhausted: false },
            review: { ...record.signals.review, attempts: 0, exhausted: false },
          },
          updatedAt: now(),
        }));
        if (!next) return failure("This pull request is no longer watched.", "not-found");
        emit({ watchId, watch: toView(next) });
        return { ok: true, value: toView(next) };
      }),

    checkNow: ({ watchId }) =>
      withRecord(watchId, async (record) => {
        if (record.paused) return failure("Resume watching before checking.");
        // Checking from this window takes the lease, so only one Host reacts to the result.
        await store.mutate((state) => {
          const latest = state.watches.find((watch) => watch.watchId === watchId);
          if (latest) latest.lease = { hostId, expiresAt: now() + leaseMs(state.settings) };
        });
        const polled = await serialize(() => pollOne(watchId, true));
        return polled ? { ok: true, value: toView(polled) } : failure("This pull request is no longer watched.", "not-found");
      }),

    confirmMerge: ({ watchId, headSha }) =>
      withRecord(watchId, async (record) =>
        serialize(async () => {
          const offer = record.mergeOffer;
          if (!offer || offer.headSha !== headSha) {
            return failure("The pull request changed since you were asked. Wait for the next offer.");
          }
          const cachedEntry = factsById.get(watchId) ?? null;
          const cachedFacts = cachedEntry?.facts ?? null;
          const readiness = evaluateExactHeadMergeReadiness({
            headSha: cachedFacts?.headSha ?? null,
            reviewedHeadSha: offer.headSha,
            requireReviewedHead: true,
            testedHeadSha: cachedEntry?.testedHeadSha ?? null,
            requireTestedHead: (cachedFacts?.checks.length ?? 0) > 0,
            state: cachedFacts?.state ?? null,
            isDraft: cachedFacts?.isDraft ?? null,
            mergeable: cachedFacts?.mergeable ?? null,
            mergeStateStatus: cachedFacts?.mergeStateStatus ?? null,
            reviewDecision: cachedFacts?.reviewDecision ?? null,
            checks: cachedFacts?.checks ?? null,
          });
          if (!readiness.ready) {
            return failure(readiness.message);
          }
          const result = await github.mergePullRequest({
            workspacePath: record.workspacePath,
            ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
            number: record.number,
            method: offer.method,
            headSha,
          });
          const next = await commit(watchId, (latest) => {
            const updated: PullRequestWatchRecord = { ...latest, updatedAt: now() };
            delete updated.mergeOffer;
            if (!result.ok) {
              updated.declinedMergeHead = headSha;
              updated.lastError = `Merge failed: ${result.error.message}`;
            }
            return updated;
          });
          if (!next) return failure("This pull request is no longer watched.", "not-found");
          emit({ watchId, watch: toView(next) });
          if (!result.ok) return result;
          logger?.info("pull request watch merged after confirmation", { watchId, number: record.number });
          const polled = await pollOne(watchId, true);
          return { ok: true, value: toView(polled ?? next) };
        }),
      ),

    declineMerge: ({ watchId }) =>
      withRecord(watchId, async () => {
        const next = await commit(watchId, (record) => {
          const updated: PullRequestWatchRecord = { ...record, updatedAt: now() };
          if (record.mergeOffer) updated.declinedMergeHead = record.mergeOffer.headSha;
          delete updated.mergeOffer;
          return updated;
        });
        if (!next) return failure("This pull request is no longer watched.", "not-found");
        emit({ watchId, watch: toView(next) });
        return { ok: true, value: toView(next) };
      }),

    async adoptLinkedPullRequests(event) {
      if (event.workspaceIdentity && isRemoteWorkspaceIdentity(event.workspaceIdentity)) return "remote";
      const { settings, watches } = await store.read();
      if (!settings.autoArchiveOnPrEnd) return "setting-off";
      const { workspaceKey, taskId } = watchKey(event);
      if (watches.some((watch) => watch.workspaceKey === workspaceKey && watch.taskId === taskId)) return "already-watched";
      const workspace = {
        workspacePath: event.workspacePath,
        ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
      };
      const status = await github.getStatus(workspace);
      const repository = status.ok ? status.value.repository : undefined;
      if (!repository) return "unavailable";
      // The newest pull request of this workspace's repository: `gh pr view <number>` runs in the workspace.
      const link = [...event.links]
        .reverse()
        .find(
          (candidate) =>
            candidate.host.toLowerCase() === repository.host.toLowerCase() &&
            candidate.owner.toLowerCase() === repository.owner.toLowerCase() &&
            candidate.repo.toLowerCase() === repository.repo.toLowerCase(),
        );
      if (!link) return "repository-mismatch";
      const result = await api.setWatch({
        ...workspace,
        taskId,
        number: link.number,
        reactions: { fixFailingCi: false, addressReviewComments: false, resolveMergeConflicts: false },
        autoMerge: { enabled: false, method: "merge" },
        autoArchive: true,
      });
      return result.ok ? "watching" : "unavailable";
    },

    dispose() {
      disposed = true;
      eventBridge.dispose();
      timer?.cancel();
      timer = null;
      emitter.dispose();
    },
  };

  // Start polling one interval after startup when active watches exist; no request is made before.
  void store
    .read()
    .then((state) => {
      scheduleNext(state.settings, state.watches.some(isActive));
      syncEvents(state.watches);
    })
    .catch((error: unknown) => {
      logger?.warn("pull request watch store could not be read", {
        error: error instanceof Error ? error.message : String(error),
      });
    });

  return api;
}
