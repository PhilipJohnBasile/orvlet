// Poll loop of one MCP task (specs/mcp-tasks-extension.md). One `tasks/get` in flight, server-chosen
// interval clamped to fixed bounds, ended by completion, the call deadline, the task TTL or an abort.
// No request is retried: an error ends the call, and the cadence is the only repetition.
import type { Logger } from "@orvlet/contracts";
import {
  MCP_TASK_CANCEL_TIMEOUT_MS,
  MCP_TASK_DEFAULT_POLL_MS,
  MCP_TASK_MAX_POLL_MS,
  MCP_TASK_MIN_POLL_MS,
} from "./adapter-policy.js";
import { isRecord } from "./adapter-values.js";
import type { McpTaskChannel } from "./task-transport.js";
import { McpTimeoutError } from "./timeout.js";

export class McpTaskFailedError extends Error {
  constructor(
    message: string,
    readonly taskId: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "McpTaskFailedError";
  }
}

export interface McpPollBounds {
  minMs: number;
  maxMs: number;
}

export const DEFAULT_MCP_POLL_BOUNDS: McpPollBounds = { minMs: MCP_TASK_MIN_POLL_MS, maxMs: MCP_TASK_MAX_POLL_MS };

export function clampMcpTaskPollInterval(value: unknown, bounds: McpPollBounds = DEFAULT_MCP_POLL_BOUNDS): number {
  const wanted = typeof value === "number" && Number.isFinite(value) ? value : MCP_TASK_DEFAULT_POLL_MS;
  return Math.min(bounds.maxMs, Math.max(bounds.minMs, Math.floor(wanted)));
}

export interface McpTaskPollInput {
  handle: Record<string, unknown>;
  channel: McpTaskChannel;
  /** Epoch ms at which the call's own budget ends. */
  deadlineAt: number;
  signal?: AbortSignal;
  timeoutMessage: string;
  /** Answers one server request of an `input_required` task; throwing cancels the task. */
  answerInput(key: string, request: Record<string, unknown>): Promise<Record<string, unknown>>;
  logger?: Logger;
  bounds?: McpPollBounds;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("The MCP task call was aborted");
}

function sleep(ms: number, signal: AbortSignal | undefined, wake?: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
    void wake?.then(finish);
  });
}

export async function pollMcpTask(input: McpTaskPollInput): Promise<Record<string, unknown>> {
  const { channel, signal, logger } = input;
  const bounds = input.bounds ?? DEFAULT_MCP_POLL_BOUNDS;
  const taskId = String(input.handle.taskId);
  const startedAt = Date.now();
  let intervalMs = clampMcpTaskPollInterval(input.handle.pollIntervalMs, bounds);
  let ttlMs = typeof input.handle.ttlMs === "number" ? input.handle.ttlMs : null;
  let polls = 0;

  const cancel = async (reason: string): Promise<void> => {
    try {
      await channel.request("tasks/cancel", { taskId }, { timeoutMs: MCP_TASK_CANCEL_TIMEOUT_MS });
    } catch (error) {
      logger?.warn("MCP task cancel request failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "mcp.task.cancel",
        reason,
        status: "failed",
        taskId,
      });
    }
  };
  const rpc = async (method: string, params: Record<string, unknown>, remainingMs: number): Promise<Record<string, unknown>> => {
    try {
      return await channel.request(method, params, signal ? { signal, timeoutMs: remainingMs } : { timeoutMs: remainingMs });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`MCP ${method} failed for task ${taskId}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };

  for (;;) {
    let wake: Promise<void> | undefined;
    let resolveWake: (() => void) | undefined;
    const off = channel.onTaskNotification(taskId, () => resolveWake?.());
    try {
      wake = new Promise<void>((resolve) => (resolveWake = resolve));
      // A notification can end the wait early, never before the minimum interval.
      // Never sleep past the call's deadline.
      const waitMs = Math.min(intervalMs, Math.max(0, input.deadlineAt - Date.now()));
      const firstMs = Math.min(bounds.minMs, waitMs);
      await sleep(firstMs, signal);
      await sleep(waitMs - firstMs, signal, wake);
    } catch (error) {
      await cancel("aborted");
      throw error;
    } finally {
      off();
    }
    const remaining = input.deadlineAt - Date.now();
    if (remaining <= 0) {
      await cancel("deadline");
      throw new McpTimeoutError(input.timeoutMessage);
    }
    if (ttlMs !== null && Date.now() - startedAt > ttlMs) {
      await cancel("ttl");
      throw new McpTaskFailedError(`MCP task ${taskId} expired after its ${ttlMs}ms time to live`, taskId);
    }
    polls += 1;
    let task: Record<string, unknown>;
    try {
      task = await rpc("tasks/get", { taskId }, remaining);
    } catch (error) {
      if (signal?.aborted) await cancel("aborted");
      throw error;
    }
    intervalMs = clampMcpTaskPollInterval(task.pollIntervalMs ?? intervalMs, bounds);
    if (typeof task.ttlMs === "number" || task.ttlMs === null) ttlMs = task.ttlMs as number | null;
    logger?.debug("MCP task polled", { event: "mcp.task.poll", polls, status: "started", taskState: String(task.status), taskId });
    switch (task.status) {
      case "completed":
        if (!isRecord(task.result)) throw new McpTaskFailedError(`MCP task ${taskId} completed without a result`, taskId);
        return task.result;
      case "failed": {
        const error = isRecord(task.error) ? task.error : {};
        throw new McpTaskFailedError(
          `MCP task ${taskId} failed: ${typeof error.message === "string" ? error.message : "no error message"}`,
          taskId,
          typeof error.code === "number" ? error.code : undefined,
        );
      }
      case "cancelled":
        throw new McpTaskFailedError(`MCP task ${taskId} was cancelled${typeof task.statusMessage === "string" ? `: ${task.statusMessage}` : ""}`, taskId);
      case "input_required": {
        const requests = isRecord(task.inputRequests) ? task.inputRequests : {};
        const inputResponses: Record<string, unknown> = {};
        try {
          for (const [key, request] of Object.entries(requests)) {
            if (!isRecord(request)) throw new Error(`input request ${key} is malformed`);
            inputResponses[key] = await input.answerInput(key, request);
          }
        } catch (error) {
          await cancel("input");
          throw new McpTaskFailedError(
            `MCP task ${taskId} needs input Orvlet cannot provide: ${error instanceof Error ? error.message : String(error)}`,
            taskId,
          );
        }
        await rpc("tasks/update", { taskId, inputResponses }, Math.max(1, input.deadlineAt - Date.now()));
        break;
      }
      case "working":
        break;
      default:
        throw new McpTaskFailedError(`MCP task ${taskId} reported an unknown status`, taskId);
    }
  }
}
