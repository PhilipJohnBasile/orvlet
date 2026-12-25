// Detached handoffs after a restart (specs/terminal-handoff-after-quit.md, "Restore in a new Local
// Host"): which terminal-host sessions this Host may restore, and whether a restored program runs.
import type { DetachedHandoffSession, TerminalHandoffPorts } from "./terminalHandoffService.js";

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The detached sessions whose lease names exactly their handoff and live owner. `complete` is false
 * when the listing or any inspect failed, so the caller tries again later; only a complete pass is
 * final. `skip` leaves out sessions the caller already holds or cannot restore.
 */
export async function findOwnedDetachedHandoffs(
  ports: Pick<TerminalHandoffPorts, "listDetached" | "inspect" | "logger">,
  skip: (session: DetachedHandoffSession) => boolean,
): Promise<{ owned: DetachedHandoffSession[]; complete: boolean }> {
  if (!ports.listDetached || !ports.inspect) return { owned: [], complete: true };
  let sessions: DetachedHandoffSession[];
  try {
    sessions = await ports.listDetached();
  } catch (error) {
    ports.logger?.warn("detached terminal handoffs could not be listed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { owned: [], complete: false };
  }
  const owned: DetachedHandoffSession[] = [];
  let complete = true;
  for (const session of sessions) {
    if (skip(session)) continue;
    try {
      const answer = await ports.inspect({
        workspacePath: session.workspaceKey,
        sessionId: session.taskId,
        handoffId: session.handoffId,
        ownerPid: session.pid,
      });
      if (answer.status === "owned") owned.push(session);
      else ports.logger?.warn("a detached terminal handoff was not restored", { taskId: session.taskId });
    } catch {
      // The runtime may still be starting: try this session again on the next call.
      complete = false;
    }
  }
  return { owned, complete };
}

/**
 * Whether a restored program still runs: the terminal host's own session list decides (a session
 * that is gone or exited is not running), so a reused process id cannot keep a dead handoff alive.
 * Without a terminal host answer, the process check is used.
 */
export async function detachedProgramRuns(
  ports: Pick<TerminalHandoffPorts, "listDetached">,
  isAlive: (pid: number) => boolean,
  hostSessionId: string,
  ownerPid: number,
): Promise<boolean> {
  if (ports.listDetached) {
    try {
      const sessions = await ports.listDetached();
      return sessions.some((session) => session.hostSessionId === hostSessionId && session.pid === ownerPid);
    } catch {
      // Fall through to the process check.
    }
  }
  return isAlive(ownerPid);
}
