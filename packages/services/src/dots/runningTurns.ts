// Local tasks with a running turn, counted from the v4 sessions-index transitions the task index
// syncer observes (specs/dots.md, "Only while you are away"): a turn start adds the task, its
// terminal phase removes it. Main uses the count for the quit/close guard and for scheduled bot
// research; the session title lets the guard name the running work (specs/desktop-windows.md §5).
import { resolveWorkspaceKey } from "@orvlet/shared";
import type { OrvletTaskIndexSyncer } from "#src/orvlet-agent/orvletTaskIndexSyncer.js";
import type { RuntimeTaskReporter } from "#src/process/runtimeProcessLifecycle.js";

type TurnTarget = { workspacePath: string; workspaceIdentity?: string; sessionId: string };

const keyOf = (target: TurnTarget) => `${resolveWorkspaceKey(target)}\u0000${target.sessionId}`;

export function trackRunningTurns(
  syncer: Pick<OrvletTaskIndexSyncer, "onSessionTurnStarted" | "onSessionTerminalEvent">,
  reporter: RuntimeTaskReporter,
  ownsTurn: (target: TurnTarget) => boolean = () => true,
): { count(): number; dispose(): void } {
  const running = new Set<string>();
  const titleByKey = new Map<string, string>();
  const report = () =>
    reporter.onRunningTaskCountChanged({
      runningTaskCount: running.size,
      runningTaskTitles: [...titleByKey.values()],
    });
  const started = syncer.onSessionTurnStarted(({ target, title }) => {
    if (!ownsTurn(target)) return;
    const key = keyOf(target);
    const before = running.size;
    running.add(key);
    const trimmed = title?.trim();
    if (trimmed) titleByKey.set(key, trimmed);
    if (running.size !== before) report();
  });
  const ended = syncer.onSessionTerminalEvent(({ target }) => {
    const key = keyOf(target);
    if (running.delete(key)) {
      titleByKey.delete(key);
      report();
    }
  });
  return {
    count: () => running.size,
    dispose() {
      started.dispose();
      ended.dispose();
    },
  };
}
