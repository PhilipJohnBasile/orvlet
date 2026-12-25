// The JSON-RPC side of `orvlet rpc` (specs/script-rpc.md): the methods offered to scripts, their
// runtime validation, error codes, discovery with JSON Schemas and the polling task watch. The bridge
// transport is `@orvlet/shared/mcp-bridge-client`; nothing here opens a listener.
import { z } from "zod";
import {
  MCP_BRIDGE_CONFIRM_TIMEOUT_MS,
  mcpBridgeParamsSchemas,
  mcpBridgeResultSchemas,
  type McpBridgeMethod,
  type McpBridgeTaskDetail,
} from "@orvlet/shared/mcp-bridge";
import { callMcpBridge, McpBridgeClientError } from "./mcp-serve/bridge-client.js";
import { describeTask } from "./mcp-serve/task-view.js";

/** Bridge methods offered to scripts. The IDE methods belong to the IDE companion. */
export const RPC_BRIDGE_METHODS = [
  "capabilities",
  "workspaces.list",
  "tasks.list",
  "tasks.read",
  "tasks.start",
  "tasks.send",
  "tasks.open",
  "tasks.readReceipt",
  "tasks.setReadReceipt",
  "models.list",
  "knowledge.search",
] as const satisfies readonly McpBridgeMethod[];
export type RpcBridgeMethod = (typeof RPC_BRIDGE_METHODS)[number];

export const MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
/** The confirmation sheet waits 50 seconds; the window then has 20 more to act. */
const CONFIRMED_TIMEOUT_MS = MCP_BRIDGE_CONFIRM_TIMEOUT_MS + 30_000;
export const WATCH_DEFAULT_INTERVAL_MS = 2_000;
export const WATCH_MIN_INTERVAL_MS = 1_000;
export const WATCH_DEFAULT_TIMEOUT_MS = 600_000;
export const WATCH_MAX_TIMEOUT_MS = 3_600_000;
const SETTLED = new Set(["done", "failed", "stopped"]);

export const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  watchTimeout: -32008,
} as const;

const BRIDGE_ERROR_CODES: Record<string, number> = {
  unauthorized: -32001,
  refused: -32003,
  not_found: -32004,
  unavailable: -32005,
  busy: -32006,
  invalid_request: -32600,
  invalid_params: -32602,
  internal: -32603,
  not_running: -32010,
  unsafe: -32011,
};

export const watchParamsSchema = z
  .object({
    taskId: z.string().min(1).max(512),
    intervalMs: z.number().int().min(WATCH_MIN_INTERVAL_MS).max(60_000).optional(),
    timeoutMs: z.number().int().min(1_000).max(WATCH_MAX_TIMEOUT_MS).optional(),
  })
  .strict();

export const requestSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string().max(128), z.number().finite()]).optional(),
    method: z.string().min(1).max(64),
    params: z.unknown().optional(),
  })
  .strict();


export interface RpcFailure {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

export class RpcError extends Error {
  constructor(readonly failure: RpcFailure) {
    super(failure.message);
  }
}

export type BridgeCaller = (method: RpcBridgeMethod, params: unknown) => Promise<unknown>;

export function createBridgeCaller(bridgeFilePath: string, version: string, timeoutMs?: number): BridgeCaller {
  return async (method, params) => {
    try {
      return await callMcpBridge(method, params as never, {
        bridgeFilePath,
        client: { name: "orvlet rpc", version },
        timeoutMs: timeoutMs ?? (method === "tasks.start" || method === "tasks.send" ? CONFIRMED_TIMEOUT_MS : DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof McpBridgeClientError) {
        throw new RpcError({
          code: BRIDGE_ERROR_CODES[error.code] ?? JSON_RPC_ERRORS.internal,
          message: error.message,
          data: { code: error.code },
        });
      }
      throw new RpcError({ code: JSON_RPC_ERRORS.internal, message: "Orvlet could not complete the request." });
    }
  };
}

export function isBridgeMethod(method: string): method is RpcBridgeMethod {
  return (RPC_BRIDGE_METHODS as readonly string[]).includes(method);
}

export function validateParams(method: RpcBridgeMethod, params: unknown): unknown {
  const parsed = mcpBridgeParamsSchemas[method].safeParse(params ?? {});
  if (!parsed.success) {
    throw new RpcError({
      code: JSON_RPC_ERRORS.invalidParams,
      message: `Invalid params for ${method}: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "params"}: ${issue.message}`)
        .join("; ")}`,
    });
  }
  return parsed.data;
}

/** The method list with JSON Schemas (`rpc.discover`, `orvlet rpc methods --json`). */
export function describeRpcMethods(): Array<{ name: string; params: unknown; result: unknown; stdioOnly?: true }> {
  const toSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { unrepresentable: "any", io: "input" });
  return [
    ...RPC_BRIDGE_METHODS.map((name) => ({
      name,
      params: toSchema(mcpBridgeParamsSchemas[name]),
      result: toSchema(mcpBridgeResultSchemas[name]),
    })),
    {
      name: "tasks.watch",
      params: toSchema(watchParamsSchema),
      result: { type: "object", description: "The task view once it settles; tasks.status notifications before." },
      stdioOnly: true as const,
    },
    { name: "rpc.discover", params: { type: "object" }, result: { type: "object" } },
  ];
}

export async function watchTask(input: {
  bridge: BridgeCaller;
  taskId: string;
  intervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  onStatus: (view: Record<string, unknown>) => void;
}): Promise<Record<string, unknown>> {
  const deadline = Date.now() + input.timeoutMs;
  let lastKey: string | null = null;
  for (;;) {
    const result = (await input.bridge("tasks.read", { taskId: input.taskId })) as { task: McpBridgeTaskDetail };
    const view = describeTask(result.task);
    const key = JSON.stringify([view.status, view.pending]);
    if (key !== lastKey) {
      lastKey = key;
      input.onStatus(view);
    }
    if (SETTLED.has(result.task.status)) return view;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new RpcError({ code: JSON_RPC_ERRORS.watchTimeout, message: "The task did not settle in time.", data: { last: view } });
    }
    await input.sleep(Math.min(input.intervalMs, remaining));
  }
}

