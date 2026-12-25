// Proactive watcher and morning brief (specs/proactive-watcher.md, row 1757). Pure decisions over
// the persisted settings/state and the items the Host's connected-source adapters return. No I/O,
// clock, network or action execution lives here.
import { z } from "zod";
import {
  answerProactiveWatcherAction,
  boundProactiveWatcherDispatchError,
  formatProactiveWatcherUncertainError,
  PROACTIVE_WATCHER_ACTION_KINDS,
  PROACTIVE_WATCHER_ANSWERED_ACTIONS_MAX,
  PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS,
  PROACTIVE_WATCHER_DISPATCH_STATES,
  PROACTIVE_WATCHER_SUMMARY_MAX_CHARS,
  type ProactiveWatcherActionDispatch,
  proactiveWatcherActionDispatchSchema,
  proactiveWatcherActionIdempotencyKey,
  type ProactiveWatcherActionKind,
  type ProactiveWatcherActionOrigin,
  proactiveWatcherActionOriginSchema,
  type ProactiveWatcherActionTarget,
  proactiveWatcherActionTargetSchema,
  type ProactiveWatcherAnswer,
  type ProactiveWatcherDispatchState,
  type ProactiveWatcherFile,
  proactiveWatcherOriginFromRoom,
  type ProactiveWatcherPendingAction,
  type ProactiveWatcherPendingBrief,
  proactiveWatcherPendingAction,
  proactiveWatcherPendingActionSchema,
  type ProactiveWatcherRoom,
  proactiveWatcherRoomMatchesOrigin,
  proactiveWatcherRoomSchema,
  type ProactiveWatcherSourceItem,
  proactiveWatcherWorkspaceKey,
  recordProactiveWatcherAnsweredAction,
  validateProactiveWatcherActionApproval,
} from "./proactive-watcher-binding.js";

export {
  answerProactiveWatcherAction,
  boundProactiveWatcherDispatchError,
  formatProactiveWatcherUncertainError,
  PROACTIVE_WATCHER_ACTION_KINDS,
  PROACTIVE_WATCHER_ANSWERED_ACTIONS_MAX,
  PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS,
  PROACTIVE_WATCHER_DISPATCH_STATES,
  PROACTIVE_WATCHER_SUMMARY_MAX_CHARS,
  type ProactiveWatcherActionDispatch,
  proactiveWatcherActionDispatchSchema,
  proactiveWatcherActionIdempotencyKey,
  type ProactiveWatcherActionKind,
  type ProactiveWatcherActionOrigin,
  proactiveWatcherActionOriginSchema,
  type ProactiveWatcherActionTarget,
  proactiveWatcherActionTargetSchema,
  type ProactiveWatcherAnswer,
  type ProactiveWatcherDispatchState,
  type ProactiveWatcherFile,
  proactiveWatcherOriginFromRoom,
  type ProactiveWatcherPendingAction,
  type ProactiveWatcherPendingBrief,
  proactiveWatcherPendingAction,
  proactiveWatcherPendingActionSchema,
  type ProactiveWatcherRoom,
  proactiveWatcherRoomMatchesOrigin,
  proactiveWatcherRoomSchema,
  type ProactiveWatcherSourceItem,
  proactiveWatcherWorkspaceKey,
  recordProactiveWatcherAnsweredAction,
  validateProactiveWatcherActionApproval,
};

export const PROACTIVE_WATCHER_VERSION = 1;
export const PROACTIVE_WATCHER_FILE_NAME = "proactive-watcher.json";
export const PROACTIVE_WATCHER_PATH_SEGMENTS = [".orvlet", "cli", PROACTIVE_WATCHER_FILE_NAME] as const;
export const PROACTIVE_WATCHER_DEFAULT_INTERVAL_HOURS = 6;
export const PROACTIVE_WATCHER_MIN_INTERVAL_HOURS = 1;
export const PROACTIVE_WATCHER_MAX_INTERVAL_HOURS = 168;
export const PROACTIVE_WATCHER_DEFAULT_MORNING_HOUR = 9;
export const PROACTIVE_WATCHER_TOPICS_MAX = 20;
export const PROACTIVE_WATCHER_TOPIC_MAX_CHARS = 120;
export const PROACTIVE_WATCHER_DISABLED_SOURCES_MAX = 50;
export const PROACTIVE_WATCHER_SEEN_MAX = 500;
export const PROACTIVE_WATCHER_PENDING_MAX = 20;
export const PROACTIVE_WATCHER_BRIEF_ITEMS_MAX = 8;
export const PROACTIVE_WATCHER_ITEM_WINDOW_MS = 7 * 86_400_000;

export interface ProactiveWatcherBrief {
  text: string;
  itemIds: string[];
  actions: ProactiveWatcherPendingAction[];
  localDate: string;
}

const singleLine = (value: string) => !/[\r\n\u0000]/u.test(value);
const topicSchema = z.string().trim().min(1).max(PROACTIVE_WATCHER_TOPIC_MAX_CHARS);
const sourceIdSchema = z.string().trim().min(1).max(80).refine(singleLine);

export const proactiveWatcherPendingBriefSchema: z.ZodType<ProactiveWatcherPendingBrief> = z
  .object({
    localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
    room: proactiveWatcherRoomSchema,
    idempotencyKey: z.string().trim().min(1).max(512).refine(singleLine),
    text: z.string().min(1).max(8_000),
    itemIds: z.array(z.string().min(1).max(500)).max(PROACTIVE_WATCHER_BRIEF_ITEMS_MAX),
    actions: z.array(proactiveWatcherPendingActionSchema).max(PROACTIVE_WATCHER_PENDING_MAX),
    evaluatedAt: z.number().int().nonnegative(),
  })
  .strict();

export const proactiveWatcherFileSchema = z
  .object({
    version: z.literal(PROACTIVE_WATCHER_VERSION),
    enabled: z.boolean(),
    intervalHours: z
      .number()
      .int()
      .min(PROACTIVE_WATCHER_MIN_INTERVAL_HOURS)
      .max(PROACTIVE_WATCHER_MAX_INTERVAL_HOURS),
    morningHour: z.number().int().min(0).max(23),
    topics: z.array(topicSchema).max(PROACTIVE_WATCHER_TOPICS_MAX),
    disabledSources: z.array(sourceIdSchema).max(PROACTIVE_WATCHER_DISABLED_SOURCES_MAX).optional(),
    room: proactiveWatcherRoomSchema.nullable(),
    lastCheckAt: z.number().int().nonnegative().optional(),
    lastBriefDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
    seenItemIds: z.array(z.string().min(1).max(500)).max(PROACTIVE_WATCHER_SEEN_MAX),
    answeredActionIds: z.array(z.string().trim().min(1).max(160)).max(PROACTIVE_WATCHER_ANSWERED_ACTIONS_MAX).optional(),
    pendingBrief: proactiveWatcherPendingBriefSchema.optional(),
    pendingActions: z.array(proactiveWatcherPendingActionSchema).max(PROACTIVE_WATCHER_PENDING_MAX),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

export const proactiveWatcherSourceItemSchema = z
  .object({
    id: z.string().trim().min(1).max(500),
    source: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(300),
    summary: z.string().trim().max(PROACTIVE_WATCHER_SUMMARY_MAX_CHARS).optional(),
    occurredAt: z.number().int().nonnegative(),
    needsAttention: z.boolean(),
    priority: z.number().int().min(0).max(3),
    topics: z.array(z.string().trim().min(1).max(PROACTIVE_WATCHER_TOPIC_MAX_CHARS)).max(20).optional(),
    action: z
      .object({
        kind: z.enum(PROACTIVE_WATCHER_ACTION_KINDS),
        summary: z.string().trim().min(1).max(PROACTIVE_WATCHER_SUMMARY_MAX_CHARS),
        body: z.string().trim().min(1).max(4_000).optional(),
        target: proactiveWatcherActionTargetSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export interface ProactiveWatcherCheckResult {
  file: ProactiveWatcherFile;
  checked: boolean;
  brief?: ProactiveWatcherBrief;
  reason?: "off" | "not-due" | "before-morning" | "already-briefed" | "nothing-needs-attention";
}

export function emptyProactiveWatcherFile(now: number): ProactiveWatcherFile {
  return {
    version: PROACTIVE_WATCHER_VERSION,
    enabled: false,
    intervalHours: PROACTIVE_WATCHER_DEFAULT_INTERVAL_HOURS,
    morningHour: PROACTIVE_WATCHER_DEFAULT_MORNING_HOUR,
    topics: [],
    room: null,
    seenItemIds: [],
    pendingActions: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function proactiveWatcherLocalDate(now: number): string {
  const date = new Date(now);
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function proactiveWatcherLocalHour(now: number): number {
  return new Date(now).getHours();
}

export function proactiveWatcherCheckDue(file: ProactiveWatcherFile, now: number): boolean {
  if (!file.enabled) return false;
  if (file.lastCheckAt === undefined) return true;
  return now - file.lastCheckAt >= file.intervalHours * 3_600_000;
}

export function proactiveWatcherItemMatches(
  file: Pick<ProactiveWatcherFile, "topics">,
  item: ProactiveWatcherSourceItem,
): boolean {
  if (file.topics.length === 0) return false;
  const haystack = [item.title, item.summary ?? "", ...(item.topics ?? [])].join("\n").toLocaleLowerCase("en-US");
  return file.topics.some((topic) => haystack.includes(topic.toLocaleLowerCase("en-US")));
}

function cleanBriefText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function dateLine(now: number): string {
  return new Date(now).toLocaleDateString("en-US", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function formatProactiveWatcherBrief(
  items: readonly ProactiveWatcherSourceItem[],
  actions: readonly ProactiveWatcherPendingAction[],
  now: number,
): string {
  const lines = [
    `Morning brief — ${dateLine(now)}`,
    "",
    items.length === 1 ? "1 item needs attention:" : `${items.length} items need attention:`,
  ];
  items.forEach((item, index) => {
    const summaryText = item.summary ? cleanBriefText(item.summary) : "";
    const summary = summaryText ? ` — ${summaryText}` : "";
    lines.push(`${index + 1}. [${cleanBriefText(item.source)}] ${cleanBriefText(item.title)}${summary}`);
  });
  if (actions.length > 0) {
    lines.push("", ...actions.map((action) => `Action (needs approval): ${cleanBriefText(action.summary)}`));
  }
  lines.push("", "Nothing has been sent, paid, signed or deleted. Approve an action in Settings → Bot to run it.");
  return lines.join("\n");
}

function isProtectedPendingAction(entry: ProactiveWatcherPendingAction): boolean {
  return entry.dispatch?.state === "in_flight" || entry.dispatch?.state === "uncertain";
}

/**
 * Admits new action proposals up to `PROACTIVE_WATCHER_PENDING_MAX` without ever evicting
 * `in_flight` or `uncertain` retry-barrier entries.
 */
export function admitProactiveWatcherPendingActions(
  existing: readonly ProactiveWatcherPendingAction[],
  proposed: readonly ProactiveWatcherPendingAction[],
): { admitted: ProactiveWatcherPendingAction[]; pendingActions: ProactiveWatcherPendingAction[] } {
  const protectedCount = existing.filter(isProtectedPendingAction).length;
  const nonProtectedBudget = Math.max(0, PROACTIVE_WATCHER_PENDING_MAX - protectedCount);
  const existingIds = new Set(existing.map((entry) => entry.id));
  const uniqueProposed = proposed.filter((action) => !existingIds.has(action.id));
  const admitted = nonProtectedBudget > 0 ? uniqueProposed.slice(0, nonProtectedBudget) : [];
  const existingWaiting = existing.filter((entry) => !isProtectedPendingAction(entry));
  const combinedWaiting = [...existingWaiting, ...admitted];
  const keptWaiting = nonProtectedBudget > 0 ? combinedWaiting.slice(-nonProtectedBudget) : [];
  const keptWaitingIds = new Set(keptWaiting.map((entry) => entry.id));
  const pendingActions = [
    ...existing.filter((entry) => isProtectedPendingAction(entry) || keptWaitingIds.has(entry.id)),
    ...admitted.filter((entry) => keptWaitingIds.has(entry.id)),
  ];
  return { admitted, pendingActions };
}

export function evaluateProactiveWatcher(params: {
  file: ProactiveWatcherFile;
  items: readonly ProactiveWatcherSourceItem[];
  now: number;
  force?: boolean;
}): ProactiveWatcherCheckResult {
  const { file, items, now, force = false } = params;
  if (!file.enabled) return { file, checked: false, reason: "off" };
  if (!force && !proactiveWatcherCheckDue(file, now)) return { file, checked: false, reason: "not-due" };
  const next: ProactiveWatcherFile = { ...file, lastCheckAt: now, updatedAt: now };
  const localDate = proactiveWatcherLocalDate(now);
  const candidates = items
    .filter((item) => item.needsAttention)
    .filter((item) => item.occurredAt >= now - PROACTIVE_WATCHER_ITEM_WINDOW_MS && item.occurredAt <= now)
    .filter((item) => !new Set(file.seenItemIds).has(item.id))
    .filter((item) => proactiveWatcherItemMatches(file, item))
    .sort((left, right) => right.priority - left.priority || right.occurredAt - left.occurredAt)
    .slice(0, PROACTIVE_WATCHER_BRIEF_ITEMS_MAX);
  if (candidates.length === 0) return { file: next, checked: true, reason: "nothing-needs-attention" };
  if (proactiveWatcherLocalHour(now) < file.morningHour) return { file: next, checked: true, reason: "before-morning" };
  if (file.lastBriefDate === localDate) return { file: next, checked: true, reason: "already-briefed" };
  const answeredIds = new Set(file.answeredActionIds ?? []);
  const proposedActions = candidates
    .map((item) => proactiveWatcherPendingAction(item, now, file.room))
    .filter((action): action is ProactiveWatcherPendingAction => action !== null)
    .filter((action) => !answeredIds.has(action.id) && !file.pendingActions.some((pending) => pending.id === action.id));
  const { admitted: actions, pendingActions } = admitProactiveWatcherPendingActions(file.pendingActions, proposedActions);
  const brief: ProactiveWatcherBrief = {
    text: formatProactiveWatcherBrief(candidates, actions, now),
    itemIds: candidates.map((item) => item.id),
    actions,
    localDate,
  };
  return {
    file: {
      ...next,
      lastBriefDate: localDate,
      seenItemIds: [...new Set([...file.seenItemIds, ...brief.itemIds])].slice(-PROACTIVE_WATCHER_SEEN_MAX),
      pendingActions,
    },
    checked: true,
    brief,
  };
}

export function sameProactiveWatcherRoom(
  left: ProactiveWatcherRoom | null | undefined,
  right: ProactiveWatcherRoom | null | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    proactiveWatcherWorkspaceKey(left) === proactiveWatcherWorkspaceKey(right) &&
    left.workspacePath === right.workspacePath &&
    left.roomId === right.roomId
  );
}

export function finalizeProactiveWatcherPendingBrief(params: {
  file: ProactiveWatcherFile;
  pendingBrief: ProactiveWatcherPendingBrief;
  answeredActionIds?: ReadonlySet<string>;
  now: number;
}): ProactiveWatcherFile {
  const { file, pendingBrief, answeredActionIds, now } = params;
  const { pendingBrief: _cleared, ...rest } = file;
  const persistedAnswered = new Set(file.answeredActionIds ?? []);
  const canAttachActions = file.lastBriefDate !== pendingBrief.localDate;
  const eligibleNewActions = canAttachActions
    ? pendingBrief.actions.filter(
        (action) =>
          !answeredActionIds?.has(action.id) &&
          !persistedAnswered.has(action.id) &&
          !file.pendingActions.some((entry) => entry.id === action.id),
      )
    : [];
  const { pendingActions } = admitProactiveWatcherPendingActions(file.pendingActions, eligibleNewActions);
  const nextBriefDate =
    file.lastBriefDate && file.lastBriefDate > pendingBrief.localDate
      ? file.lastBriefDate
      : pendingBrief.localDate;
  return {
    ...rest,
    lastCheckAt: Math.max(file.lastCheckAt ?? 0, pendingBrief.evaluatedAt),
    lastBriefDate: nextBriefDate,
    seenItemIds: [...new Set([...file.seenItemIds, ...pendingBrief.itemIds])].slice(-PROACTIVE_WATCHER_SEEN_MAX),
    pendingActions,
    updatedAt: Math.max(pendingBrief.evaluatedAt, now),
  };
}
