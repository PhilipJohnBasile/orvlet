// The local Host's proactive watcher (specs/proactive-watcher.md, row 1757): one opt-in schedule,
// one morning brief in a Work chat room, and exact actions that wait for approval. The file, the
// timer and the sources belong to this Mac; nothing is sent while Orvlet is closed.
import type {
  ProactiveWatcherActionTarget,
  ProactiveWatcherFile,
  ProactiveWatcherPendingAction,
} from "@orvlet/shared/proactive-watcher";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ProactiveWatcherActionStatusView {
  /** Live or pinned outgoing sender identity (for example `me@example.com` or `Team / user`). */
  senderIdentity?: string;
  /** Pinned sender identity captured when the action was proposed. */
  pinnedIdentity?: string;
  /** Readable warning when an action is uncertain, unbound, or stale against current room/account state. */
  warning?: string;
  /** True when the action can be approved and dispatched in the current configuration. */
  canApprove: boolean;
}

export interface ProactiveWatcherView {
  file: ProactiveWatcherFile | null;
  filePath: string;
  /** Readable problem with the file or a source, never a credential. */
  error?: string;
  sources: Array<{ id: string; label: string }>;
  nextCheckAt?: number;
  /** Attention rating on this Mac (rows 2771, 2778): how the model scores against the user's own ratings. */
  attention?: ProactiveWatcherAttentionView;
  /** Live sender identity and staleness/dispatch warnings keyed by pending action id. */
  actionStatuses?: Record<string, ProactiveWatcherActionStatusView>;
}

export interface ProactiveWatcherAttentionView {
  examples: number;
  useful: number;
  dismissed: number;
  accuracy: number | null;
  /** Items from recent briefs the user can still rate, newest first. */
  recent: Array<{ id: string; source: string; title: string; score: number; reasons: string[]; rating?: "useful" | "not-useful" }>;
}

export interface ProactiveWatcherCheckView {
  checked: boolean;
  sent: boolean;
  reason?: string;
  itemIds: string[];
  errors: string[];
}

export interface ProactiveWatcherAnswerView {
  ok: boolean;
  approved: boolean;
  message?: string;
}

/**
 * Settings → Bot reads and changes the watcher through this service on the Local Host. A Host
 * without it (an older or remote Host) shows the watcher as unavailable.
 */
export interface IProactiveWatcherService {
  getWatcher(): Promise<ProactiveWatcherView>;
  /** Changes the user's settings only (never the state fields). */
  updateWatcher(settings: {
    enabled?: boolean;
    intervalHours?: number;
    morningHour?: number;
    topics?: string[];
    disabledSources?: string[];
    room?: { workspacePath: string; workspaceIdentity?: string; roomId: string } | null;
  }): Promise<ProactiveWatcherView>;
  /** One explicit check, subject to the same interval and morning rules. */
  checkNow(): Promise<ProactiveWatcherCheckView>;
  /** Approves or declines one exact pending action; approve runs it once. */
  answerWatcherAction(params: { actionId: string; approve: boolean }): Promise<ProactiveWatcherAnswerView>;
  /** Rates an item of a recent brief; the on-device attention model learns from it (never sent anywhere). */
  rateWatcherItem(params: { itemId: string; useful: boolean }): Promise<ProactiveWatcherView>;
}

export const IProactiveWatcherService = createServiceDescriptor<IProactiveWatcherService>(
  ServiceChannels.ProactiveWatcher,
);

export type { ProactiveWatcherActionTarget, ProactiveWatcherFile, ProactiveWatcherPendingAction };
