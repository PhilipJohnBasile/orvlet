import { HostResponseTypes } from "@orvlet/shared/channels";
import type { ComputerUseCommand, ComputerUseExecuteResult } from "@orvlet/shared/computerUse";

/**
 * Host ↔ Main bridge for Computer Use (specs/computer-use.md). The Host forwards validated
 * commands to Main, which owns the native helper, and correlates the results by request id.
 * When the user presses Stop, Main tells the Host which session was acting; the Host then stops
 * that session's turn through its own task service.
 */

interface ComputerUseExecuteRequestMessage {
  type: typeof HostResponseTypes.ComputerUseExecuteRequest;
  requestId: string;
  sessionId: string;
  turnId?: string;
  workspaceKey?: string;
  readOnlyApps?: string[];
  deniedApps?: string[];
  command: ComputerUseCommand;
}

interface PendingEntry {
  resolve(result: ComputerUseExecuteResult): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ComputerUseMainBridge {
  execute(input: {
    requestId: string;
    sessionId: string;
    turnId?: string;
    workspaceKey?: string;
    workspacePath: string;
    workspaceIdentity?: string;
    readOnlyApps?: readonly string[];
    deniedApps?: readonly string[];
    command: ComputerUseCommand;
  }): Promise<ComputerUseExecuteResult>;
  handleResult(message: { requestId: string; result: ComputerUseExecuteResult }): void;
  /** Main reported a user Stop for `sessionId`. */
  handleStop(message: { sessionId: string; turnId?: string }): Promise<void>;
  dispose(): void;
}

/** Above Main's own per-command deadlines (typing long text may take a while). */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export function createComputerUseMainBridge(deps: {
  postToMain(message: ComputerUseExecuteRequestMessage): void;
  stopSession(target: { sessionId: string; workspacePath: string; workspaceIdentity?: string }): Promise<void>;
  logger: { warn(message: string, details?: Record<string, unknown>): void };
  timeoutMs?: number;
}): ComputerUseMainBridge {
  const pending = new Map<string, PendingEntry>();
  const sessionWorkspaces = new Map<string, { workspacePath: string; workspaceIdentity?: string }>();

  return {
    execute(input) {
      sessionWorkspaces.set(input.sessionId, {
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      });
      return new Promise<ComputerUseExecuteResult>((resolve) => {
        if (pending.has(input.requestId)) {
          resolve({ ok: false, error: { code: "invalid_request", message: "Duplicate Computer Use request id." } });
          return;
        }
        const timer = setTimeout(() => {
          pending.delete(input.requestId);
          resolve({ ok: false, error: { code: "timeout", message: "Computer Use did not answer in time." } });
        }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        pending.set(input.requestId, { resolve, timer });
        try {
          deps.postToMain({
            type: HostResponseTypes.ComputerUseExecuteRequest,
            requestId: input.requestId,
            sessionId: input.sessionId,
            ...(input.turnId ? { turnId: input.turnId } : {}),
            ...(input.workspaceKey ? { workspaceKey: input.workspaceKey } : {}),
            ...(input.readOnlyApps ? { readOnlyApps: [...input.readOnlyApps] } : {}),
            ...(input.deniedApps ? { deniedApps: [...input.deniedApps] } : {}),
            command: input.command,
          });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(input.requestId);
          resolve({
            ok: false,
            error: {
              code: "not_supported",
              message: `Computer Use is not available: ${error instanceof Error ? error.message : String(error)}`,
            },
          });
        }
      });
    },

    handleResult({ requestId, result }) {
      const entry = pending.get(requestId);
      if (!entry) return; // Late result after a timeout or dispose.
      pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.resolve(result);
    },

    async handleStop({ sessionId }) {
      const workspace = sessionWorkspaces.get(sessionId);
      if (!workspace) return;
      try {
        await deps.stopSession({ sessionId, ...workspace });
      } catch (error) {
        deps.logger.warn("Computer Use stop could not interrupt the session", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    dispose() {
      for (const [requestId, entry] of pending) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error: { code: "not_supported", message: "The window is closing." } });
        pending.delete(requestId);
      }
      sessionWorkspaces.clear();
    },
  };
}
