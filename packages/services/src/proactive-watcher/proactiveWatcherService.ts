// The proactive watcher service (specs/proactive-watcher.md, row 1757). Owns one private settings
// and state file, the check timer, the connected-source reads and the one Work chat delivery. Pure
// decisions live in @orvlet/shared/proactive-watcher; this module coordinates checks and dispatches.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  answerProactiveWatcherAction, emptyProactiveWatcherFile, evaluateProactiveWatcher, finalizeProactiveWatcherPendingBrief,
  proactiveWatcherCheckDue, proactiveWatcherFileSchema, proactiveWatcherLocalDate, proactiveWatcherSourceItemSchema,
  proactiveWatcherWorkspaceKey, sameProactiveWatcherRoom, PROACTIVE_WATCHER_DISABLED_SOURCES_MAX, PROACTIVE_WATCHER_ITEM_WINDOW_MS, PROACTIVE_WATCHER_MAX_INTERVAL_HOURS,
  PROACTIVE_WATCHER_MIN_INTERVAL_HOURS, PROACTIVE_WATCHER_PATH_SEGMENTS, PROACTIVE_WATCHER_TOPICS_MAX, PROACTIVE_WATCHER_TOPIC_MAX_CHARS,
  type ProactiveWatcherFile, type ProactiveWatcherPendingAction, type ProactiveWatcherPendingBrief, type ProactiveWatcherRoom, type ProactiveWatcherSourceItem,
} from "@orvlet/shared/proactive-watcher";
import { attentionPriority, rateAttention, untracedBriefNumbers } from "@orvlet/shared/proactiveAttention";
import type { AccountConnectorSummariesHost } from "../account-connectors/accountConnectors.js";
import { IProactiveWatcherService, type ProactiveWatcherAnswerView, type ProactiveWatcherCheckView, type ProactiveWatcherView } from "./proactiveWatcher.js";
import { inspectProactiveWatcherActions, verifyProactiveWatcherActionBeforeDispatch } from "./proactiveWatcherActionExecutor.js";
import { createProactiveWatcherStateStore, type RecentAttentionItem } from "./proactiveWatcherStateStore.js";

const CHECK_TICK_MS = 60_000;

export interface ProactiveWatcherSourceContext {
  room: ProactiveWatcherRoom | null;
  reportError?: (message: string) => void;
}

export interface ProactiveWatcherSource {
  id: string;
  label: string;
  readItems(since: number, now: number, context?: ProactiveWatcherSourceContext): Promise<ProactiveWatcherSourceItem[]>;
  close?(): void;
}

export interface ProactiveWatcherTimers {
  now(): number;
  every(run: () => Promise<void> | void, ms: number): { stop(): void };
}

const realTimers: ProactiveWatcherTimers = {
  now: Date.now,
  every(run, ms) {
    const handle = setInterval(() => void run(), ms);
    handle.unref?.();
    return { stop: () => clearInterval(handle) };
  },
};

export interface ProactiveWatcherServiceOptions {
  /** Defaults to ~/.orvlet/cli/proactive-watcher.json. */
  filePath?: string;
  sources?: readonly ProactiveWatcherSource[];
  /** Live connected-account summaries for pinning and pre-dispatch sender/revision verification. */
  summariesFor?: AccountConnectorSummariesHost;
  /** Posts the brief into the chosen Work chat room (specs/bot-rooms.md). */
  deliver?: (brief: string, room: ProactiveWatcherRoom, context?: { idempotencyKey?: string }) => Promise<void>;
  /** Checks whether a brief idempotencyKey was already committed to the room board after a crash. */
  isBriefDelivered?: (room: ProactiveWatcherRoom, idempotencyKey: string) => Promise<boolean>;
  /** Runs one approved exact action; the watcher never calls it without an approve answer. */
  executeAction?: (action: ProactiveWatcherPendingAction, context: { room: ProactiveWatcherRoom; idempotencyKey: string }) => Promise<void>;
  timers?: ProactiveWatcherTimers;
  autoStart?: boolean;
  /** Optional lock wait cap in milliseconds (defaults to 10_000). */
  lockMaxWaitMs?: number;
  logger?: { warn(message: string, details?: unknown): void };
}

export function resolveProactiveWatcherFilePath(home = homedir()): string {
  return join(home, ...PROACTIVE_WATCHER_PATH_SEGMENTS);
}

type EvaluatedCheckStep =
  | { deliver: false; view: ProactiveWatcherCheckView }
  | { deliver: true; staged: ProactiveWatcherPendingBrief; briefToken: string; rated: RecentAttentionItem[]; answeredActionIds: Set<string> };

export function createProactiveWatcherService(options: ProactiveWatcherServiceOptions = {}) {
  const filePath = options.filePath ?? resolveProactiveWatcherFilePath();
  const timers = options.timers ?? realTimers;
  const sources = options.sources ?? [];
  const logger = options.logger ?? { warn: () => undefined };
  const store = createProactiveWatcherStateStore({
    filePath,
    now: () => timers.now(),
    ...(options.lockMaxWaitMs !== undefined ? { lockMaxWaitMs: options.lockMaxWaitMs } : {}),
    ...(options.isBriefDelivered ? { isBriefDelivered: options.isBriefDelivered } : {}),
  });
  let runningCheck: Promise<unknown> = Promise.resolve();
  let timer: { stop(): void } | null = null;

  /** Serializes source checks against other checks without blocking settings edits or action answers. */
  const serializeCheck = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = runningCheck.then(work, work);
    runningCheck = next.catch(() => undefined);
    return next;
  };

  function roomNeedsDelivery(file: ProactiveWatcherFile): string | undefined {
    if (!file.room) return "Choose a Work chat room for the morning brief.";
    if (!options.deliver) return "This host cannot post to Work chat.";
    return undefined;
  }

  async function buildView(file: ProactiveWatcherFile | null, error?: string, activeActionIds: ReadonlySet<string> = new Set<string>()): Promise<ProactiveWatcherView> {
    const nextCheckAt = file?.enabled && file.lastCheckAt !== undefined ? file.lastCheckAt + file.intervalHours * 3_600_000 : file?.enabled ? timers.now() : undefined;
    const actionStatuses = await inspectProactiveWatcherActions({
      file,
      ...(options.summariesFor ? { summariesFor: options.summariesFor } : {}),
      activeActionIds,
      uncertainErrors: store.latchedErrorsForFile(file),
    });
    return {
      file,
      filePath,
      ...(error ? { error } : {}),
      ...(file?.room && options.deliver === undefined ? { error: "This host cannot post to Work chat." } : {}),
      sources: sources.map((source) => ({ id: source.id, label: source.label })),
      ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
      attention: await store.attentionView(),
      ...(Object.keys(actionStatuses).length > 0 ? { actionStatuses } : {}),
    };
  }

  async function readSources(since: number, now: number, room: ProactiveWatcherRoom | null, disabledSources: ReadonlySet<string>) {
    const taggedItems: Array<{ sourceId: string; item: ProactiveWatcherSourceItem }> = [];
    const errors: string[] = [];
    for (const source of sources) {
      if (disabledSources.has(source.id)) continue;
      try {
        const found = await source.readItems(since, now, { room, reportError: (message) => errors.push(`${source.label}: ${message}`) });
        for (const raw of found) {
          const parsed = proactiveWatcherSourceItemSchema.safeParse(raw);
          if (parsed.success) taggedItems.push({ sourceId: source.id, item: parsed.data });
          else errors.push(`${source.label}: an item was invalid and was skipped.`);
        }
      } catch (error) {
        errors.push(`${source.label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { taggedItems, errors };
  }

  async function deliverAndFinalize(params: { staged: ProactiveWatcherPendingBrief; briefToken: string; rated: RecentAttentionItem[]; answeredActionIds: ReadonlySet<string>; errors: string[] }): Promise<ProactiveWatcherCheckView> {
    const { staged, briefToken, rated, answeredActionIds, errors } = params;
    try {
      try {
        await options.deliver!(staged.text, staged.room, { idempotencyKey: staged.idempotencyKey });
      } catch (deliverErr) {
        let outcome: "delivered" | "not_delivered" | "unknown" = "not_delivered";
        if (options.isBriefDelivered) {
          outcome = await options.isBriefDelivered(staged.room, staged.idempotencyKey).then((ok) => (ok ? "delivered" : "not_delivered"), () => "unknown");
        }
        if (outcome !== "delivered") {
          if (outcome === "not_delivered") {
            await store.withFileLock(async () => {
              const latest = await store.reconcileLocked();
              if (!latest.error && !latest.pendingBriefError && latest.file?.pendingBrief?.idempotencyKey === staged.idempotencyKey) {
                const { pendingBrief: _drop, ...rest } = latest.file;
                await store.write({ ...rest, updatedAt: Math.max(staged.evaluatedAt, timers.now()) });
              }
            }).catch(() => undefined);
          }
          throw deliverErr;
        }
      }
      await store.appendRecentAttention(rated);
      await store.withFileLock(async () => {
        const afterDeliver = await store.reconcileLocked();
        if (afterDeliver.error || !afterDeliver.file) throw new Error(afterDeliver.error ?? "The proactive watcher state could not be saved.");
        if (afterDeliver.file.lastBriefDate === staged.localDate && !afterDeliver.file.pendingBrief) return;
        await store.write(finalizeProactiveWatcherPendingBrief({ file: afterDeliver.file, pendingBrief: staged, answeredActionIds, now: Math.max(staged.evaluatedAt, timers.now()) }));
      });
    } finally {
      await store.releaseBriefLease(briefToken);
    }
    return { checked: true, sent: true, itemIds: staged.itemIds, errors };
  }

  async function check(force: boolean): Promise<ProactiveWatcherCheckView> {
    const preflight = await store.withFileLock(async () => {
      const reconciled = await store.reconcileLocked();
      if (reconciled.error) throw new Error(reconciled.error);
      if (!reconciled.file) {
        if (!force) {
          return { mode: "done" as const, view: { checked: false, sent: false, reason: "off", itemIds: [], errors: [] } };
        }
        throw new Error("Turn on the proactive watcher first.");
      }
      let file = reconciled.file;
      if (!file.enabled) return { mode: "done" as const, view: { checked: false, sent: false, reason: "off", itemIds: [], errors: [] } };
      const startedAt = timers.now();
      if (file.pendingBrief) {
        if (reconciled.pendingBriefError) {
          return { mode: "done" as const, view: { checked: true, sent: false, reason: reconciled.pendingBriefError, itemIds: file.pendingBrief.itemIds, errors: [reconciled.pendingBriefError] } };
        }
        if (reconciled.activeBrief || (await store.hasActiveBriefLease())) {
          return { mode: "done" as const, view: { checked: true, sent: false, reason: "already-briefed", itemIds: [], errors: [] } };
        }
        const today = proactiveWatcherLocalDate(startedAt);
        if (file.pendingBrief.localDate === today && file.lastBriefDate !== today && sameProactiveWatcherRoom(file.pendingBrief.room, file.room)) {
          const problem = roomNeedsDelivery(file);
          if (problem) return { mode: "done" as const, view: { checked: true, sent: false, reason: problem, itemIds: file.pendingBrief.itemIds, errors: [] } };
          const briefToken = await store.claimBriefLeaseLocked(today, startedAt);
          if (!briefToken) return { mode: "done" as const, view: { checked: true, sent: false, reason: "already-briefed", itemIds: [], errors: [] } };
          return { mode: "replay" as const, staged: file.pendingBrief, briefToken };
        }
        const { pendingBrief: _stale, ...cleaned } = file;
        file = { ...cleaned, updatedAt: startedAt };
        await store.write(file);
      }
      if (!force && !proactiveWatcherCheckDue(file, startedAt)) return { mode: "done" as const, view: { checked: false, sent: false, reason: "not-due", itemIds: [], errors: [] } };
      return {
        mode: "read" as const,
        since: startedAt - PROACTIVE_WATCHER_ITEM_WINDOW_MS,
        roomSnapshot: file.room,
        disabledAtStart: new Set(file.disabledSources ?? []),
        initialActionIds: new Set(file.pendingActions.map((entry) => entry.id)),
        initialActionItemIds: new Set(file.pendingActions.map((entry) => entry.itemId).filter((id): id is string => Boolean(id))),
      };
    });
    if (preflight.mode === "done") return preflight.view;
    if (preflight.mode === "replay") {
      return deliverAndFinalize({ staged: preflight.staged, briefToken: preflight.briefToken, rated: [], answeredActionIds: new Set(), errors: [] });
    }

    const { taggedItems, errors } = await readSources(preflight.since, timers.now(), preflight.roomSnapshot, preflight.disabledAtStart);

    const evaluated = await store.withFileLock(async (): Promise<EvaluatedCheckStep> => {
      const reconciled = await store.reconcileLocked();
      if (reconciled.error || !reconciled.file) throw new Error(reconciled.error ?? "Turn on the proactive watcher first.");
      const current = reconciled.file;
      if (!current.enabled) return { deliver: false, view: { checked: false, sent: false, reason: "off", itemIds: [], errors } };
      if (reconciled.pendingBriefError) return { deliver: false, view: { checked: true, sent: false, reason: reconciled.pendingBriefError, itemIds: current.pendingBrief?.itemIds ?? [], errors: [...errors, reconciled.pendingBriefError] } };
      if (reconciled.activeBrief || current.pendingBrief) return { deliver: false, view: { checked: true, sent: false, reason: "already-briefed", itemIds: [], errors } };
      const evalNow = timers.now();
      if (preflight.roomSnapshot !== null && current.room !== null && !sameProactiveWatcherRoom(preflight.roomSnapshot, current.room)) {
        await store.write({ ...current, lastCheckAt: evalNow, updatedAt: evalNow });
        return { deliver: false, view: { checked: true, sent: false, reason: "The morning brief room changed during the check; run Check now to check the new room.", itemIds: [], errors } };
      }
      const answeredActionIds = new Set([...preflight.initialActionIds].filter((id) => !current.pendingActions.some((entry) => entry.id === id)));
      const answeredItemIds = new Set([...preflight.initialActionItemIds].filter((itemId) => !current.pendingActions.some((entry) => entry.itemId === itemId)));
      const currentDisabled = new Set(current.disabledSources ?? []);
      const rawItems = taggedItems
        .filter((entry) => !currentDisabled.has(entry.sourceId))
        .map((entry) => entry.item)
        .filter((item) => !answeredItemIds.has(item.id));

      const attention = await store.readAttention();
      const ratings = new Map<string, { score: number; reasons: string[] }>();
      const items = rawItems.map((item) => {
        const rating = rateAttention(item, attention.model);
        ratings.set(item.id, { score: rating.score, reasons: rating.reasons });
        return { ...item, needsAttention: item.needsAttention && rating.needsAttention, priority: attentionPriority(rating.score) };
      });
      const outcome = evaluateProactiveWatcher({ file: current, items, now: evalNow, force });
      if (!outcome.checked) return { deliver: false, view: { checked: false, sent: false, reason: outcome.reason ?? "not-due", itemIds: [], errors } };
      if (!outcome.brief) {
        await store.write(outcome.file);
        return { deliver: false, view: { checked: true, sent: false, ...(outcome.reason ? { reason: outcome.reason } : {}), itemIds: [], errors } };
      }
      const included = items.filter((item) => outcome.brief!.itemIds.includes(item.id));
      const untraced = untracedBriefNumbers(outcome.brief.text, rawItems, included.length);
      if (untraced.length > 0) {
        await store.write({ ...current, lastCheckAt: evalNow, updatedAt: evalNow });
        return { deliver: false, view: { checked: true, sent: false, reason: `The brief stated numbers no source returned (${untraced.slice(0, 3).join(", ")}), so it was not sent.`, itemIds: [], errors } };
      }
      const problem = roomNeedsDelivery(current);
      if (problem) {
        await store.write({ ...current, lastCheckAt: evalNow, updatedAt: evalNow });
        return { deliver: false, view: { checked: true, sent: false, reason: problem, itemIds: outcome.brief.itemIds, errors } };
      }
      const briefToken = await store.claimBriefLeaseLocked(outcome.brief.localDate, evalNow);
      if (!briefToken) {
        await store.write({ ...current, lastCheckAt: evalNow, updatedAt: evalNow });
        return { deliver: false, view: { checked: true, sent: false, reason: "already-briefed", itemIds: [], errors } };
      }
      const targetRoom = current.room!;
      const persistedAnswered = new Set(current.answeredActionIds ?? []);
      const staged: ProactiveWatcherPendingBrief = {
        localDate: outcome.brief.localDate,
        room: targetRoom,
        idempotencyKey: `pw-brief:${proactiveWatcherWorkspaceKey(targetRoom)}:${targetRoom.roomId}:${outcome.brief.localDate}`,
        text: outcome.brief.text,
        itemIds: outcome.brief.itemIds,
        actions: outcome.brief.actions.filter((action) => !answeredActionIds.has(action.id) && !persistedAnswered.has(action.id)),
        evaluatedAt: evalNow,
      };
      try {
        await store.write({ ...current, pendingBrief: staged, updatedAt: evalNow });
      } catch (writeErr) {
        await store.releaseBriefLease(briefToken);
        throw writeErr;
      }
      const rated: RecentAttentionItem[] = included.map((item) => ({ item, ...(ratings.get(item.id) ?? { score: 0.5, reasons: [] }) }));
      return { deliver: true, staged, briefToken, rated, answeredActionIds };
    });
    if (!evaluated.deliver) return evaluated.view;
    return deliverAndFinalize({ staged: evaluated.staged, briefToken: evaluated.briefToken, rated: evaluated.rated, answeredActionIds: evaluated.answeredActionIds, errors });
  }

  const service: IProactiveWatcherService & { start(): void; dispose(): void } = {
    async getWatcher() {
      const reconciled = await store.readAndReconcile();
      return buildView(reconciled.file, reconciled.error ?? reconciled.pendingBriefError, reconciled.activeIds);
    },

    async rateWatcherItem({ itemId, useful }) {
      await store.recordItemRating(itemId, useful, timers.now());
      const reconciled = await store.readAndReconcile();
      return buildView(reconciled.file, reconciled.error ?? reconciled.pendingBriefError, reconciled.activeIds);
    },

    async updateWatcher(settings) {
      return store.withFileLock(async () => {
        const reconciled = await store.reconcileLocked();
        if (reconciled.error) throw new Error(reconciled.error);
        const now = timers.now();
        const base = reconciled.file ?? emptyProactiveWatcherFile(now);
        const topics =
          settings.topics === undefined
            ? base.topics
            : [...new Set(settings.topics.map((topic) => topic.trim()).filter(Boolean))].slice(0, PROACTIVE_WATCHER_TOPICS_MAX);
        if (topics.some((topic) => topic.length > PROACTIVE_WATCHER_TOPIC_MAX_CHARS)) {
          throw new Error(`A topic is at most ${PROACTIVE_WATCHER_TOPIC_MAX_CHARS} characters.`);
        }
        const disabledSources =
          settings.disabledSources === undefined
            ? base.disabledSources
            : [...new Set(settings.disabledSources.map((sourceId) => sourceId.trim()).filter(Boolean))].slice(0, PROACTIVE_WATCHER_DISABLED_SOURCES_MAX);
        if (settings.intervalHours !== undefined && (!Number.isInteger(settings.intervalHours) || settings.intervalHours < PROACTIVE_WATCHER_MIN_INTERVAL_HOURS || settings.intervalHours > PROACTIVE_WATCHER_MAX_INTERVAL_HOURS)) {
          throw new Error(`The interval is ${PROACTIVE_WATCHER_MIN_INTERVAL_HOURS} to ${PROACTIVE_WATCHER_MAX_INTERVAL_HOURS} hours.`);
        }
        if (settings.morningHour !== undefined && (!Number.isInteger(settings.morningHour) || settings.morningHour < 0 || settings.morningHour > 23)) {
          throw new Error("The morning hour is 0 to 23.");
        }
        const { disabledSources: _previousDisabledSources, ...restCurrent } = base;
        const next = proactiveWatcherFileSchema.parse({
          ...restCurrent,
          enabled: settings.enabled ?? base.enabled,
          intervalHours: settings.intervalHours ?? base.intervalHours,
          morningHour: settings.morningHour ?? base.morningHour,
          topics,
          ...(disabledSources && disabledSources.length > 0 ? { disabledSources } : {}),
          room: settings.room === undefined ? base.room : settings.room,
          updatedAt: now,
        });
        if (next.enabled && next.topics.length === 0) throw new Error("Add at least one topic before turning on the proactive watcher.");
        await store.write(next);
        return buildView(next, undefined, reconciled.activeIds);
      });
    },

    async checkNow() {
      return serializeCheck(() => check(true));
    },

    async answerWatcherAction({ actionId, approve }): Promise<ProactiveWatcherAnswerView> {
      const prepared = await store.withFileLock(async () => {
        const reconciled = await store.reconcileLocked();
        if (reconciled.error || !reconciled.file) throw new Error(reconciled.error ?? "Turn on the proactive watcher first.");
        const isActive = reconciled.activeIds.has(actionId);
        if (!approve) {
          if (isActive) return { done: true as const, result: { ok: false, approved: false, message: "This action is currently being sent; wait for the attempt to finish." } };
          const now = timers.now();
          const pendingItemId = reconciled.file.pendingActions.find((entry) => entry.id === actionId)?.itemId;
          const declined = answerProactiveWatcherAction(reconciled.file, actionId, false, now);
          if (!declined.ok) return { done: true as const, result: { ok: false, approved: false, message: declined.reason } };
          await store.write(declined.file);
          store.clearLatch(actionId);
          await store.recordItemRating(pendingItemId, false, now);
          return { done: true as const, result: { ok: true, approved: false } };
        }
        if (isActive) return { done: true as const, result: { ok: false, approved: false, message: "This action is already being sent." } };
        const latchedMessage = store.getLatch(actionId);
        if (latchedMessage) return { done: true as const, result: { ok: false, approved: false, message: latchedMessage } };
        const now = timers.now();
        const candidate = reconciled.file.pendingActions.find((entry) => entry.id === actionId);
        if (!candidate) return { done: true as const, result: { ok: false, approved: false, message: "That action is no longer pending." } };
        if (!options.executeAction) return { done: true as const, result: { ok: false, approved: false, message: "This action cannot run on this host." } };
        const verified = await verifyProactiveWatcherActionBeforeDispatch({
          file: reconciled.file,
          action: candidate,
          ...(options.summariesFor ? { summariesFor: options.summariesFor } : {}),
        });
        if (!verified.ok) return { done: true as const, result: { ok: false, approved: false, message: verified.message } };
        const answer = answerProactiveWatcherAction(reconciled.file, actionId, true, now);
        if (!answer.ok || !answer.approved) {
          return { done: true as const, result: { ok: false, approved: false, message: answer.ok ? "The action was not approved." : answer.reason } };
        }
        const lease = await store.beginDispatchLocked(reconciled.file, candidate, now);
        return { done: false as const, ...lease };
      });

      if (prepared.done) return prepared.result;
      return store.completeDispatch({
        action: prepared.action,
        room: prepared.room,
        idempotencyKey: prepared.idempotencyKey,
        ownerToken: prepared.ownerToken,
        startedAt: prepared.startedAt,
        executeAction: options.executeAction!,
      });
    },

    start() {
      if (timer) return;
      const tick = () =>
        serializeCheck(() => check(false))
          .then(() => undefined)
          .catch((error: unknown) => logger.warn("proactive watcher check failed", { error: String(error) }));
      timer = timers.every(tick, CHECK_TICK_MS);
      void tick();
    },

    dispose() {
      timer?.stop();
      timer = null;
      for (const source of sources) source.close?.();
    },
  };
  if (options.autoStart) service.start();
  return Object.assign(service, { disposeAll: () => service.dispose() });
}
