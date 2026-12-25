// Step 3 of Move to runner (specs/cloud-runner-sessions.md, "Desktop: Move to runner";
// specs/task-host-move.md, "Desktop"): the move goes to the window Host's service of exactly the
// remote workspace session the move connected, and Move back goes to the runner task's own session.
// The desktop renderer keeps that service only on an SSH session's services
// (buildRemoteWorkspaceSessionServices); the window's own services are never used for it.
import type {
  IRunnerHandoffService,
  RunnerHandoffCopyRequest,
  RunnerHandoffMoveResult,
  RunnerMoveBackRequest,
  RunnerMoveBackResult,
} from "@orvlet/services";
import { getRemoteWorkspaceSession } from "@/store/remoteWorkspaceSessionStore.js";

export const RUNNER_CONNECTION_CANNOT_RECEIVE =
  "This connection cannot receive a project. Reconnect and try again.";
export const RUNNER_CONNECTION_CANNOT_RETURN =
  "This task's runner connection is not open. Reconnect it and try again.";

function sessionService(remoteSessionId: string): IRunnerHandoffService | undefined {
  const session = getRemoteWorkspaceSession(remoteSessionId);
  return session?.target?.kind === "ssh" ? session.services.runnerHandoffService : undefined;
}

/**
 * Moves the project through the session's own SSH connection: its Git state into a runner worktree,
 * or a copy when the repository has no commit. Refuses at once without the service (no channel wait).
 */
export function copyProjectOverRunnerSession(
  remoteSessionId: string,
  request: RunnerHandoffCopyRequest,
): Promise<RunnerHandoffMoveResult> {
  const service = sessionService(remoteSessionId);
  if (!service) return Promise.reject(new Error(RUNNER_CONNECTION_CANNOT_RECEIVE));
  return service.moveLocalProject(request);
}

/** Move back to this Mac through the runner task's own SSH connection. */
export function moveTaskBackOverRunnerSession(
  remoteSessionId: string,
  request: RunnerMoveBackRequest,
): Promise<RunnerMoveBackResult> {
  const service = sessionService(remoteSessionId);
  if (!service) return Promise.reject(new Error(RUNNER_CONNECTION_CANNOT_RETURN));
  return service.moveTaskBack(request);
}
