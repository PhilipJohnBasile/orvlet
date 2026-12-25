// Sends this window's waiting, running, unread and recent tasks to Main for the Dock menu and the
// menu bar extra (specs/native-desktop-edges.md). Only when the summary changes, debounced.
// The same summary carries the provider-reported limits the macOS widgets show
// (specs/macos-widgets.md, "Provider limits"): read from this window's local Host's rate-limit
// records of its most recently active tasks, never from the network.
import { useEffect, useRef } from "react";
import type { TaskMenuProviderLimit, WindowTaskMenuSummary } from "@orvlet/shared";
import type { ProviderRateLimitSnapshot } from "@orvlet/shared/provider-rate-limits";
import { providerLimitsFromRateLimits } from "@orvlet/shared/widget-snapshot";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { deriveWindowTaskMenuSummary, type TaskMenuTaskInput } from "@/lib/taskMenuSummary.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

const SYNC_DEBOUNCE_MS = 250;
/** Limits are re-read at most this often, and only from tasks whose agent is already running. */
const LIMITS_REFRESH_MS = 60_000;
const LIMITS_MAX_TASKS = 3;
/** Even with new activity, limits are not re-read more often than this. */
const LIMITS_MIN_INTERVAL_MS = 5_000;

/** Tasks in this window's non-archived task lists (the sidebar's cache, like the Agent Manager). */
function collectTasks(): TaskMenuTaskInput[] {
  const { resultsByQueryKey, taskMetaByEntityKey } = useTaskQueryCacheStore.getState();
  const listed = new Set<string>();
  const archived = new Set<string>();
  for (const result of Object.values(resultsByQueryKey)) {
    if (result.descriptor.search) continue;
    const target = result.descriptor.kind === "archived" ? archived : listed;
    for (const key of result.taskKeys) target.add(key);
  }
  const tasks = new Map<string, TaskMenuTaskInput>();
  for (const key of listed) {
    if (archived.has(key)) continue;
    const task = taskMetaByEntityKey[key];
    if (!task || tasks.has(task.taskId)) continue;
    tasks.set(task.taskId, {
      taskId: task.taskId,
      title: task.title,
      updatedAt: task.updatedAt,
      ...(typeof task.unreadAt === "number" ? { unreadAt: task.unreadAt } : {}),
    });
  }
  return [...tasks.values()];
}

/** The local tasks whose Host records are read for limits: most recently active first. */
export function limitSourceTasks(): Array<{
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
  lastActivityAt: number;
}> {
  return listLiveSessionsIndexes()
    // Connected hosts report their own limits; this window reads only its local Host.
    .filter((index) => !index.endpointKey)
    .flatMap((index) =>
      index.sessions.map((session) => ({
        workspacePath: index.workspacePath,
        ...(index.workspaceIdentity ? { workspaceIdentity: index.workspaceIdentity } : {}),
        sessionId: session.sessionId,
        lastActivityAt: session.lastActivityAt,
      })),
    )
    .toSorted((left, right) => right.lastActivityAt - left.lastActivityAt)
    .slice(0, LIMITS_MAX_TASKS);
}

export function useDesktopTaskMenuSummarySync(enabled: boolean): void {
  const platform = useOptionalPlatform();
  const services = useOptionalServices();
  const orvletAgentService = services?.orvletAgentService;
  const { intl } = useOrvletIntl();
  const fallbackTitle = intl.formatMessage({ id: "nativeEdges.taskMenu.untitledTask" });
  const lastSentRef = useRef<string | null>(null);

  useEffect(() => {
    const sync = platform?.syncWindowTaskMenuSummary;
    if (!enabled || !sync) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let limits: TaskMenuProviderLimit[] = [];
    let limitsReadAt = 0;
    let limitsSourceKey = "";
    let limitsReading = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const readLimits = async () => {
      const read = orvletAgentService?.readProviderRateLimits?.bind(orvletAgentService);
      if (!read || limitsReading) return;
      const sources = limitSourceTasks();
      // Re-read when a source task had new activity (a new response may carry new headers), and
      // otherwise at most once a minute.
      const sourceKey = JSON.stringify(sources.map((task) => [task.sessionId, task.lastActivityAt]));
      const elapsed = Date.now() - limitsReadAt;
      if (sources.length === 0 || (sourceKey === limitsSourceKey ? elapsed < LIMITS_REFRESH_MS : elapsed < LIMITS_MIN_INTERVAL_MS)) {
        // New activity inside the minimum interval: read once when it ends.
        if (sourceKey !== limitsSourceKey && sources.length > 0 && retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void readLimits();
          }, LIMITS_MIN_INTERVAL_MS - elapsed);
        }
        return;
      }
      limitsReading = true;
      limitsReadAt = Date.now();
      limitsSourceKey = sourceKey;
      const snapshots: ProviderRateLimitSnapshot[] = [];
      for (const { lastActivityAt: _lastActivityAt, ...task } of sources) {
        // "existing-only": a task whose agent is not running contributes nothing; nothing starts.
        const result = await read(task).catch(() => null);
        if (result) snapshots.push(...result.providers);
      }
      limitsReading = false;
      if (disposed) return;
      const next = providerLimitsFromRateLimits(snapshots);
      if (JSON.stringify(next) === JSON.stringify(limits)) return;
      limits = next;
      schedule();
    };
    const send = () => {
      timer = null;
      const tasksSummary = deriveWindowTaskMenuSummary({
        sessions: listLiveSessionsIndexes().flatMap((index) => index.sessions),
        tasks: collectTasks(),
        fallbackTitle,
      });
      const summary: WindowTaskMenuSummary = limits.length
        ? { ...tasksSummary, limits: limits.slice(0, 4) }
        : tasksSummary;
      const serialized = JSON.stringify(summary);
      void readLimits();
      if (serialized === lastSentRef.current) return;
      lastSentRef.current = serialized;
      sync(summary);
    };
    const schedule = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(send, SYNC_DEBOUNCE_MS);
    };
    const unsubscribeIndexes = observeAllSessionsIndexes(schedule);
    const unsubscribeStore = useTaskQueryCacheStore.subscribe(schedule);
    schedule();
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      if (retryTimer !== null) clearTimeout(retryTimer);
      unsubscribeIndexes();
      unsubscribeStore();
    };
  }, [enabled, fallbackTitle, orvletAgentService, platform]);
}
