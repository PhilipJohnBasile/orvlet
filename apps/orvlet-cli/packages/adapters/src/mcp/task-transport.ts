// Task side channel of one MCP connection (specs/mcp-tasks-extension.md). The SDK client rejects
// `resultType: "task"` and has no `tasks/*` methods, so a thin proxy around the real transport
// (1) turns a task handle answering a request into a marked placeholder result, (2) sends the
// `tasks/*` requests with string ids that never collide with the SDK's numeric ones, and (3) hands
// `notifications/tasks` to the poller. Everything else passes through to the real transport.
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import { MCP_TASK_RESULT_META_KEY } from "./adapter-policy.js";
import { isRecord } from "./adapter-values.js";

export class McpTaskRpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = "McpTaskRpcError";
  }
}

export interface McpTaskChannel {
  /** One JSON-RPC request outside the SDK; never retried. */
  request(method: string, params: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs: number }): Promise<Record<string, unknown>>;
  /** Calls `listener` for each `notifications/tasks` of the task until the returned function runs. */
  onTaskNotification(taskId: string, listener: () => void): () => void;
}

interface Pending {
  resolve(result: Record<string, unknown>): void;
  reject(error: Error): void;
}

export function createTaskTransport(
  inner: Transport,
  envelope: () => Record<string, unknown>,
): { transport: Transport; channel: McpTaskChannel } {
  const pending = new Map<string, Pending>();
  const listeners = new Map<string, Set<() => void>>();
  let downstream: Transport["onmessage"];
  let counter = 0;

  inner.onmessage = (message, extra) => {
    const raw = message as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    if (typeof raw.id === "string" && pending.has(raw.id)) {
      const entry = pending.get(raw.id)!;
      pending.delete(raw.id);
      if (isRecord(raw.error)) {
        entry.reject(new McpTaskRpcError(String(raw.error.message ?? "MCP error"), typeof raw.error.code === "number" ? raw.error.code : -32603));
      } else entry.resolve(isRecord(raw.result) ? raw.result : {});
      return;
    }
    if (raw.method === "notifications/tasks" && isRecord(raw.params) && typeof raw.params.taskId === "string") {
      for (const listener of listeners.get(raw.params.taskId) ?? []) listener();
      return;
    }
    if (isRecord(raw.result) && raw.result.resultType === "task" && typeof raw.result.taskId === "string") {
      const { resultType: _type, _meta: _unused, ...task } = raw.result;
      const placeholder = {
        ...raw,
        result: {
          resultType: "complete",
          isError: true,
          content: [{ type: "text", text: "The MCP server returned a task handle that was not followed." }],
          _meta: { [MCP_TASK_RESULT_META_KEY]: task },
        },
      };
      downstream?.(placeholder as unknown as JSONRPCMessage, extra);
      return;
    }
    downstream?.(message, extra);
  };

  const transport = new Proxy(inner, {
    get(target, property) {
      if (property === "onmessage") return downstream;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    set(target, property, value) {
      if (property === "onmessage") downstream = value as Transport["onmessage"];
      else Reflect.set(target, property, value, target);
      return true;
    },
  });

  const channel: McpTaskChannel = {
    request(method, params, options) {
      const id = `orvlet-task-${++counter}`;
      return new Promise((resolve, reject) => {
        const signal = options.signal;
        let timer: NodeJS.Timeout | undefined;
        const settle = (action: () => void): void => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          pending.delete(id);
          action();
        };
        const onAbort = (): void => settle(() => reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted")));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => settle(() => reject(new Error(`MCP ${method} timed out after ${options.timeoutMs}ms`))), options.timeoutMs);
        pending.set(id, { resolve: (value) => settle(() => resolve(value)), reject: (error) => settle(() => reject(error)) });
        inner
          .send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope() } } as unknown as JSONRPCMessage)
          .catch((error: unknown) => settle(() => reject(error instanceof Error ? error : new Error(String(error)))));
      });
    },
    onTaskNotification(taskId, listener) {
      const set = listeners.get(taskId) ?? new Set();
      set.add(listener);
      listeners.set(taskId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(taskId);
      };
    },
  };
  return { transport, channel };
}
