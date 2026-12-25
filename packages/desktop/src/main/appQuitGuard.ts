// Quit and window-close guard (specs/desktop-windows.md "Quit guard"): quitting or closing the last
// main window while agent tasks run (or temporary chats are open) asks first, because the action
// interrupts the runs or discards the chats. Main owns only the per-Host running reports the Hosts
// send; the decision and the dialog text are here so they can be tested. Settings → General can
// turn the running-task question off (specs/settings-structure.md).

/** A Host's running agent sessions: the count, and the task titles that are still running. */
export interface HostRunningTaskReport {
  runningTaskCount: number;
  runningTaskTitles: readonly string[];
}

/** Running agent sessions reported by each Host process (AgentRunningTaskCountChanged). */
export class HostRunningTaskCounts<Host> {
  private readonly reports = new Map<Host, HostRunningTaskReport>();

  /** A report replaces the Host's previous one; zero forgets the Host. */
  report(host: Host, runningTaskCount: number, runningTaskTitles: readonly string[] = []): void {
    if (runningTaskCount > 0) {
      this.reports.set(host, {
        runningTaskCount,
        runningTaskTitles: runningTaskTitles.map((title) => title.trim()).filter(Boolean),
      });
    } else {
      this.reports.delete(host);
    }
  }

  /** A Host that exited runs nothing. */
  forget(host: Host): void {
    this.reports.delete(host);
  }

  forHost(host: Host): HostRunningTaskReport {
    return this.reports.get(host) ?? { runningTaskCount: 0, runningTaskTitles: [] };
  }

  total(): number {
    let total = 0;
    for (const report of this.reports.values()) total += report.runningTaskCount;
    return total;
  }

  /** Distinct task titles across Hosts, in report order; empty for untracked prompt turns. */
  titles(): string[] {
    const seen = new Set<string>();
    const titles: string[] = [];
    for (const report of this.reports.values()) {
      for (const title of report.runningTaskTitles) {
        if (seen.has(title)) continue;
        seen.add(title);
        titles.push(title);
      }
    }
    return titles;
  }
}

export interface AppQuitState {
  runningAgentSessionCount: number;
  /** Titles of the running tasks the Hosts know; an untracked prompt turn has no title. */
  runningTaskTitles?: readonly string[];
  temporaryChatCount: number;
  /** Settings → General "Ask before closing while tasks run"; absent means on. */
  confirmWhileRunning?: boolean;
}

export function shouldConfirmAppQuit(state: AppQuitState): boolean {
  return (
    (state.confirmWhileRunning !== false && state.runningAgentSessionCount > 0) ||
    state.temporaryChatCount > 0
  );
}

/** A quit, a hide on macOS, or a real close that shuts down a window’s Host. */
export type AppQuitAction = "quit" | "close" | "close-host";

export interface AppQuitDialogOptions {
  type: "question";
  buttons: [string, string];
  defaultId: number;
  cancelId: number;
  title: string;
  message: string;
  detail: string;
}

const NAMED_TASKS_LIMIT = 3;

function runningTaskLine(state: Omit<AppQuitState, "temporaryChatCount">, action: AppQuitAction): string | null {
  if (state.runningAgentSessionCount <= 0) return null;
  const titles = (state.runningTaskTitles ?? [])
    .map((title) => title.trim())
    .filter(Boolean)
    .slice(0, NAMED_TASKS_LIMIT);
  const consequence =
    action === "quit"
      ? "Quitting interrupts them."
      : action === "close-host"
        ? "Closing this window can interrupt these tasks, even in other windows."
        : "They keep running after the window closes.";
  if (titles.length === 0) {
    const sessions = state.runningAgentSessionCount === 1 ? "1 agent task" : `${state.runningAgentSessionCount} agent tasks`;
    return `In progress: ${sessions}. ${consequence}`;
  }
  const remaining = state.runningAgentSessionCount - titles.length;
  const list = titles.map((title) => `"${title}"`).join(", ");
  const more = remaining > 0 ? ` and ${remaining} more` : "";
  return `Running: ${list}${more}. ${consequence}`;
}

/** Quit is button 0; Cancel (button 1) is the default and the Escape answer. */
export function buildAppQuitDialogOptions(
  state: AppQuitState,
  action: AppQuitAction = "quit",
): AppQuitDialogOptions {
  const detailLines = [
    runningTaskLine(state, action),
    // Closing the last window does not discard temporary chats; only quitting does.
    action === "quit" && state.temporaryChatCount > 0
      ? `Temporary chats: ${state.temporaryChatCount}. They are not saved and will be discarded.`
      : null,
  ].filter((line): line is string => line !== null);
  const close = action !== "quit";
  return {
    type: "question",
    buttons: [close ? "Close" : "Quit", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    title: close ? "Confirm Close" : "Confirm Quit",
    message: close ? "Close this window?" : "Quit Orvlet?",
    detail: detailLines.join("\n"),
  };
}

/**
 * Returns true when the action may proceed: without a reason to ask, or when the user chose the
 * action button. `showDialog` returns the index of the chosen button.
 */
export function confirmAppQuitWith(
  state: AppQuitState,
  showDialog: (options: AppQuitDialogOptions) => number,
  action: AppQuitAction = "quit",
): boolean {
  if (!shouldConfirmAppQuit(state)) return true;
  return showDialog(buildAppQuitDialogOptions(state, action)) === 0;
}
