// Pull request watch service contract (specs/pull-request-watch.md).
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type PullRequestAutoArchiveOutcome,
  type PullRequestWatchChangeEvent,
  type PullRequestWatchResult,
  type PullRequestWatchSetRequest,
  type PullRequestWatchSettings,
  type PullRequestWatchTaskRef,
  type PullRequestWatchUpdateRequest,
  type PullRequestWatchView,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface PullRequestWatchScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface IPullRequestWatchService {
  getSettings(): Promise<PullRequestWatchSettings>;
  updateSettings(patch: Partial<PullRequestWatchSettings>): Promise<PullRequestWatchSettings>;
  /** Watches of one project, or all watches when no scope is given. */
  listWatches(scope?: PullRequestWatchScope): Promise<PullRequestWatchView[]>;
  getWatch(ref: PullRequestWatchTaskRef): Promise<PullRequestWatchView | null>;
  /** Creates the task's watch, or replaces its reactions and auto-merge choice. */
  setWatch(request: PullRequestWatchSetRequest): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  updateWatch(request: PullRequestWatchUpdateRequest): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  removeWatch(params: { watchId: string }): Promise<void>;
  /**
   * Snooze the task until its pull request changes (row 3075): no follow-up turn is sent meanwhile; on a
   * review, comment, check result, merge conflict, merge or close the task wakes with one note and the
   * watch pauses, so no agent turn starts until the user resumes.
   */
  snoozeWatch(params: { watchId: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  /** Ends a snooze, or dismisses the note after a wake. */
  clearSnooze(params: { watchId: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  /** Clears a pause, takes the lease and polls at once. */
  resumeWatch(params: { watchId: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  resetAttempts(params: { watchId: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  checkNow(params: { watchId: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  /** Merges only the head commit the user confirmed. */
  confirmMerge(params: { watchId: string; headSha: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  declineMerge(params: { watchId: string }): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  /**
   * Auto-archive when the PR ended (specs/task-quick-actions.md §2): moves a pending watch to
   * claimed under the file lock; only the caller that gets `claimed: true` archives the task.
   */
  claimAutoArchive(params: { watchId: string }): Promise<{ claimed: boolean }>;
  /** Records what the claiming renderer did. */
  reportAutoArchive(params: { watchId: string; outcome: PullRequestAutoArchiveOutcome }): Promise<void>;
  readonly onDidChangeWatch: Event<PullRequestWatchChangeEvent>;
}

export const IPullRequestWatchService = createServiceDescriptor<IPullRequestWatchService>(
  ServiceChannels.PullRequestWatch,
);
