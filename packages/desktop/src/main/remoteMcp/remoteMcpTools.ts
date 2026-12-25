// The MCP JSON-RPC surface of `POST /mcp` (specs/remote-mcp-oauth.md, "The MCP endpoint"): the
// read-only subset of `orvlet mcp serve`, reached through the existing in-process MCP bridge
// controller. Every request and every bridge answer is validated at runtime; the bridge keeps its
// own rules (workspace keys, projections, owner/lease routing). Electron-free.
import {
  mcpBridgeParamsSchemas,
  mcpBridgeResultSchemas,
  type McpBridgeClientInfo,
  type McpBridgeTaskDetail,
} from "@orvlet/shared/mcp-bridge";
import {
  capMcpTaskMode,
  mcpModeAdmitsClass,
  mcpScopeAllowsTask,
  mcpScopeAllowsWorkspace,
  mcpToolSpec,
  type McpAccessGrant,
} from "@orvlet/shared/mcp-access";
import { exceedsMcpToolInputElements, MCP_MAX_TOOL_INPUT_ELEMENTS } from "@orvlet/shared";
import { admitsRemoteBridgeMethod, type RemoteBridgeMethod } from "../mcpBridge/remoteBridgeAdmission.js";
import { z } from "zod";
import {
  buildRemoteMcpDiscoverResult,
  checkRemoteMcp2xEnvelope,
  negotiateRemoteMcpVersion,
  REMOTE_MCP_LIST_TTL_MS,
  REMOTE_MCP_SERVER_NAME,
  remoteMcpJsonRpcRequestSchema as jsonRpcRequestSchema,
  remoteMcpRpcError as rpcError,
  remoteMcpRpcResult as rpcResult,
  remoteMcpToolText as toolText,
  type JsonRpcId,
  type RemoteMcp2xHeaders,
  type RemoteMcpRpcAnswer,
} from "./remoteMcpProtocol2x.js";

export {
  negotiateRemoteMcpVersion,
  REMOTE_MCP_PROTOCOL_VERSIONS,
  REMOTE_MCP_SERVER_NAME,
  type RemoteMcpRpcAnswer,
} from "./remoteMcpProtocol2x.js";

/** The in-process bridge (`McpBridgeController.handle`); throws `{ error: { code, message } }` refusals. */
export type RemoteMcpBridgeMethod = RemoteBridgeMethod;
export type RemoteMcpBridge = (
  method: RemoteMcpBridgeMethod,
  params: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
  /** `preApproved`: the grant is in full mode, so the per-call confirmation sheet is skipped. */
  options?: { preApproved?: boolean; liveMode?: () => McpAccessGrant["mode"] | null },
) => Promise<unknown>;

/** What the tools need of the grant, read at each call so a change in Settings applies at once. */
export interface RemoteMcpAccessPort {
  get(): McpAccessGrant | null;
  recordLaunched(taskId: string): Promise<void>;
  /** Batches this grant created, for `cancel_batch`. */
  batches: Map<string, string[]>;
}

import { REMOTE_MCP_MAX_BATCH, REMOTE_MCP_MAX_WAIT_SECONDS, remoteMcpToolsFor } from "./remoteMcpToolDefinitions.js";
export { REMOTE_MCP_MAX_BATCH, REMOTE_MCP_MAX_WAIT_SECONDS, REMOTE_MCP_TOOL_DEFINITIONS, remoteMcpToolsFor } from "./remoteMcpToolDefinitions.js";

const SETTLED = new Set(["failed", "stopped", "done", "cancelled"]);

const taskId = z.string().trim().min(1).max(512);
const workspaceKey = z.string().trim().min(1).max(4096);
const promptText = z.string().trim().min(1).max(20_000);
const taskMode = z.enum(["ask", "plan"]);

const inputSchemas = {
  list_workspaces: z.object({}).strict(),
  list_tasks: z.object({ workspace: workspaceKey.optional() }).strict(),
  get_task: z.object({ task_id: taskId }).strict(),
  read_transcript: z.object({ task_id: taskId }).strict(),
  list_models: z.object({}).strict(),
  wait_for_task: z.object({ task_id: taskId, timeout_seconds: z.number().int().min(1).max(REMOTE_MCP_MAX_WAIT_SECONDS).optional() }).strict(),
  start_task: z
    .object({ workspace: workspaceKey, prompt: promptText, mode: taskMode.optional(), worktree: z.boolean().optional(), provider: z.string().max(256).optional(), model: z.string().max(512).optional() })
    .strict(),
  send_message: z.object({ task_id: taskId, text: promptText }).strict(),
  interrupt_task: z.object({ task_id: taskId }).strict(),
  update_task: z
    .object({ task_id: taskId, title: z.string().trim().min(1).max(200).optional(), pinned: z.boolean().optional(), archived: z.boolean().optional() })
    .strict()
    .refine((v) => v.title !== undefined || v.pinned !== undefined || v.archived !== undefined, { message: "Nothing to update." }),
  create_batch: z
    .object({ workspace: workspaceKey, prompts: z.array(promptText).min(1).max(REMOTE_MCP_MAX_BATCH), mode: taskMode.optional() })
    .strict(),
  cancel_batch: z.object({ batch_id: z.string().trim().min(1).max(64) }).strict(),
  list_scheduled_tasks: z.object({ workspace: workspaceKey }).strict(),
  manage_scheduled_task: z.object({ workspace: workspaceKey, id: z.string().trim().min(1).max(200), action: z.enum(["enable", "disable", "run_now"]) }).strict(),
} as const;

type ToolName = keyof typeof inputSchemas;

const INSTRUCTIONS =
  "Access to the user's Orvlet app on their own Mac, at the mode the user chose in Orvlet (read only by default). Tool approvals and questions are answered by the user in Orvlet.";

function describeTask(task: McpBridgeTaskDetail): Record<string, unknown> {
  const pending = task.pending
    ? task.pending.kind === "approval"
      ? { kind: "approval", title: task.pending.title, answer: "The user approves or denies this in Orvlet." }
      : { kind: "question", prompt: task.pending.prompt, answer: "The user answers this in Orvlet." }
    : null;
  let result: string | undefined;
  if (SETTLED.has(task.status)) {
    for (let index = task.items.length - 1; index >= 0; index -= 1) {
      const item = task.items[index];
      if (item?.kind === "assistant" && item.text.trim()) {
        result = item.text;
        break;
      }
    }
  }
  return { task_id: task.taskId, title: task.title, status: task.status, pending, ...(result !== undefined ? { result } : {}) };
}

function bridgeMessage(error: unknown): string | null {
  const candidate = (error as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof candidate === "string" && candidate.length > 0 ? candidate.slice(0, 500) : null;
}

function isToolName(name: unknown): name is ToolName {
  return typeof name === "string" && Object.hasOwn(inputSchemas, name);
}

class ToolRefusal extends Error {}
const refuse = (message: string): never => {
  throw new ToolRefusal(message);
};

interface CallContext {
  bridge: RemoteMcpBridge;
  client: McpBridgeClientInfo;
  signal: AbortSignal;
  access: McpAccessGrant;
  port: RemoteMcpAccessPort;
  sleep(ms: number): Promise<void>;
  now(): number;
}

async function ask<M extends "workspaces.list" | "tasks.list" | "tasks.read" | "models.list">(ctx: CallContext, method: M, params: unknown) {
  const validParams = mcpBridgeParamsSchemas[method].parse(params);
  const answer = await ctx.bridge(method, validParams, ctx.client, ctx.signal);
  const parsed = mcpBridgeResultSchemas[method].safeParse(answer);
  if (!parsed.success) throw new Error("bridge answer invalid");
  return parsed.data as z.infer<(typeof mcpBridgeResultSchemas)[M]>;
}

/** The task as the app lists it, or a refusal when it is unknown or outside the grant's scope. */
async function taskInScope(ctx: CallContext, id: string) {
  const { tasks } = await ask(ctx, "tasks.list", {});
  const task = tasks.find((candidate) => candidate.taskId === id);
  if (!task) return refuse("No open Orvlet window has this task.");
  // Remote workspaces are keyed by identity, never by path alone; the scope holds the same key the list returns.
  if (!mcpScopeAllowsTask(ctx.access, { taskId: task.taskId, workspace: task.workspace })) {
    return refuse("This task is outside the projects and tasks this client was given. Nothing was done.");
  }
  return task;
}

async function startOne(ctx: CallContext, input: { workspace: string; prompt: string; mode?: "ask" | "plan" | undefined; worktree?: boolean | undefined; provider?: string | undefined; model?: string | undefined }) {
  if (!mcpScopeAllowsWorkspace(ctx.access, input.workspace)) {
    return refuse("This project is outside what this client was given. The user adds it in Orvlet Settings → Remote control.");
  }
  const applied = capMcpTaskMode(ctx.access.mode, input.mode ?? "ask");
  if (!applied) return refuse("Read-only access cannot start tasks.");
  const params = mcpBridgeParamsSchemas["tasks.start"].parse({
    workspace: input.workspace,
    prompt: input.prompt,
    mode: applied,
    ...(input.worktree ? { worktree: true } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
  });
  const answer = await ctx.bridge("tasks.start", params, ctx.client, ctx.signal, { preApproved: ctx.access.mode === "full" });
  const started = mcpBridgeResultSchemas["tasks.start"].parse(answer);
  await ctx.port.recordLaunched(started.taskId);
  return { task_id: started.taskId, workspace: started.workspace, mode: applied, ...(applied !== (input.mode ?? "ask") ? { mode_lowered_from: input.mode ?? "ask" } : {}) };
}

async function callTool(name: ToolName, args: unknown, ctx: CallContext): Promise<Record<string, unknown>> {
  switch (name) {
    case "list_workspaces":
      return toolText(await ask(ctx, "workspaces.list", {}));
    case "list_tasks": {
      const input = inputSchemas.list_tasks.parse(args);
      return toolText(await ask(ctx, "tasks.list", input.workspace ? { workspace: input.workspace } : {}));
    }
    case "get_task": {
      const input = inputSchemas.get_task.parse(args);
      const read = await ask(ctx, "tasks.read", { taskId: input.task_id });
      return toolText(describeTask(read.task));
    }
    case "read_transcript": {
      const input = inputSchemas.read_transcript.parse(args);
      const read = await ask(ctx, "tasks.read", { taskId: input.task_id });
      return toolText({
        task_id: read.task.taskId,
        title: read.task.title,
        status: read.task.status,
        older_items_omitted: read.task.olderItemsOmitted,
        items: read.task.items,
      });
    }
    case "list_models":
      return toolText(await ask(ctx, "models.list", {}));
    case "wait_for_task": {
      const input = inputSchemas.wait_for_task.parse(args);
      const deadline = ctx.now() + (input.timeout_seconds ?? 30) * 1000;
      for (;;) {
        const read = await ask(ctx, "tasks.read", { taskId: input.task_id });
        const done = SETTLED.has(read.task.status) || read.task.pending != null;
        if (done || ctx.signal.aborted || ctx.now() >= deadline) return toolText({ ...describeTask(read.task), timed_out: !done });
        await ctx.sleep(Math.min(1000, Math.max(1, deadline - ctx.now())));
      }
    }
    case "start_task":
      return toolText(await startOne(ctx, inputSchemas.start_task.parse(args)));
    case "send_message": {
      const input = inputSchemas.send_message.parse(args);
      await taskInScope(ctx, input.task_id);
      const params = mcpBridgeParamsSchemas["tasks.send"].parse({ taskId: input.task_id, text: input.text });
      const answer = await ctx.bridge("tasks.send", params, ctx.client, ctx.signal, { preApproved: ctx.access.mode === "full" });
      return toolText({ task_id: mcpBridgeResultSchemas["tasks.send"].parse(answer).taskId, sent: true });
    }
    case "interrupt_task": {
      const input = inputSchemas.interrupt_task.parse(args);
      await taskInScope(ctx, input.task_id);
      const answer = (await ctx.bridge("tasks.interrupt", { taskId: input.task_id }, ctx.client, ctx.signal)) as { interrupted?: boolean };
      return toolText({ task_id: input.task_id, interrupted: answer?.interrupted === true });
    }
    case "update_task": {
      const input = inputSchemas.update_task.parse(args);
      await taskInScope(ctx, input.task_id);
      const { task_id, ...changes } = input;
      const answer = await ctx.bridge("tasks.update", { taskId: task_id, ...changes }, ctx.client, ctx.signal);
      return toolText(answer);
    }
    case "create_batch": {
      const input = inputSchemas.create_batch.parse(args);
      if (!mcpScopeAllowsWorkspace(ctx.access, input.workspace)) return refuse("This project is outside what this client was given.");
      const started: Array<Record<string, unknown>> = [];
      const ids: string[] = [];
      for (const prompt of input.prompts) {
        const one = await startOne(ctx, { workspace: input.workspace, prompt, mode: input.mode });
        started.push(one);
        ids.push(String(one.task_id));
      }
      const batchId = `batch-${ctx.now().toString(36)}-${ctx.port.batches.size}`;
      ctx.port.batches.set(batchId, ids);
      while (ctx.port.batches.size > 20) ctx.port.batches.delete(ctx.port.batches.keys().next().value as string);
      return toolText({ batch_id: batchId, tasks: started });
    }
    case "cancel_batch": {
      const input = inputSchemas.cancel_batch.parse(args);
      const ids = ctx.port.batches.get(input.batch_id);
      if (!ids) return refuse("This client has no batch with that id.");
      const results: Array<{ task_id: string; interrupted: boolean }> = [];
      for (const id of ids) {
        await taskInScope(ctx, id);
        const answer = (await ctx.bridge("tasks.interrupt", { taskId: id }, ctx.client, ctx.signal)) as { interrupted?: boolean };
        results.push({ task_id: id, interrupted: answer?.interrupted === true });
      }
      return toolText({ batch_id: input.batch_id, tasks: results });
    }
    case "list_scheduled_tasks": {
      const input = inputSchemas.list_scheduled_tasks.parse(args);
      if (!mcpScopeAllowsWorkspace(ctx.access, input.workspace)) return refuse("This project is outside what this client was given.");
      const answer = await ctx.bridge("automations.list", { workspace: input.workspace }, ctx.client, ctx.signal);
      return toolText({ scheduled_tasks: (answer as { automations?: unknown }).automations ?? [] });
    }
    case "manage_scheduled_task": {
      const input = inputSchemas.manage_scheduled_task.parse(args);
      if (!mcpScopeAllowsWorkspace(ctx.access, input.workspace)) return refuse("This project is outside what this client was given.");
      return toolText(await ctx.bridge("automations.manage", { workspace: input.workspace, automationId: input.id, action: input.action }, ctx.client, ctx.signal));
    }
  }
}

/**
 * Answers one JSON-RPC message for a grant that was authorized for this request. `stillLive` is
 * re-checked right before a tool runs, so a revoke between authorization and the call refuses it.
 * `access` is read at the call, so a change of mode in Settings applies to the next call.
 */
export async function handleRemoteMcpRpc(input: {
  message: unknown;
  bridge: RemoteMcpBridge;
  clientName: string;
  version: string;
  signal: AbortSignal;
  stillLive: () => boolean;
  access: RemoteMcpAccessPort;
  eventsEnabled?: boolean;
  headers?: RemoteMcp2xHeaders;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<RemoteMcpRpcAnswer> {
  const parsed = jsonRpcRequestSchema.safeParse(input.message);
  if (!parsed.success) {
    const rawId = (input.message as { id?: unknown } | null)?.id;
    const id: JsonRpcId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    return rpcError(id, -32600, "Invalid JSON-RPC request.");
  }
  const { id, method, params } = parsed.data;
  if (id === undefined) return { kind: "accepted" };
  const revoked = () => rpcError(id, -32001, "This MCP client's access was revoked or expired.");
  const envelope = checkRemoteMcp2xEnvelope(method, params, input.headers);
  if (!envelope.ok) {
    return rpcError(id, envelope.code, envelope.message, {
      ...(envelope.data ? { data: envelope.data } : {}),
      ...(envelope.httpStatus !== undefined ? { httpStatus: envelope.httpStatus } : {}),
    });
  }
  const isModern = envelope.isModern;

  switch (method) {
    case "server/discover": {
      if (params !== undefined && !envelope.paramsRecord) {
        return rpcError(id, -32602, "Invalid server/discover parameters.");
      }
      return rpcResult(
        id,
        buildRemoteMcpDiscoverResult({
          version: input.version,
          instructions: INSTRUCTIONS,
          eventsEnabled: input.eventsEnabled,
        }),
        true,
      );
    }
    case "initialize": {
      const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: negotiateRemoteMcpVersion(requested),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: REMOTE_MCP_SERVER_NAME, version: input.version },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {}, isModern);
    case "tools/list": {
      const access = input.access.get();
      if (!access) return revoked();
      return rpcResult(
        id,
        {
          tools: remoteMcpToolsFor(access),
          ...(isModern ? { ttlMs: REMOTE_MCP_LIST_TTL_MS, cacheScope: "private" } : {}),
        },
        isModern,
      );
    }
    case "tools/call": {
      const call = params as { name?: unknown; arguments?: unknown } | undefined;
      if (!isToolName(call?.name)) return rpcError(id, -32602, "Unknown tool.");
      if (exceedsMcpToolInputElements(call?.arguments)) {
        return rpcError(
          id,
          -32602,
          `Invalid arguments for tool ${call.name}: arguments contain more than the maximum of ${MCP_MAX_TOOL_INPUT_ELEMENTS} elements`,
        );
      }
      const name: ToolName = call.name;
      const args = inputSchemas[name].safeParse(call.arguments ?? {});
      if (!args.success) return rpcError(id, -32602, `${name}: ${args.error.issues[0]?.message ?? "invalid arguments"}`);
      if (!input.stillLive() || input.signal.aborted) return revoked();
      const access = input.access.get();
      if (!access) return revoked();
      const spec = mcpToolSpec(name);
      if (!spec || !mcpModeAdmitsClass(access.mode, spec.class)) {
        return rpcResult(
          id,
          toolText(
            `This client has ${access.mode === "read" ? "read-only" : access.mode} access, which does not include ${name}. The user can change it in Orvlet Settings → Remote control. Nothing was done.`,
            true,
          ),
          isModern,
        );
      }
      const client: McpBridgeClientInfo = { name: `Remote MCP client “${input.clientName}”`.slice(0, 100), version: "" };
      const ctx: CallContext = {
        bridge: (method, params, caller, signal, options) => {
          const liveMode = () => {
            const live = input.access.get();
            return !signal.aborted && input.stillLive() && live?.mode === access.mode ? live.mode : null;
          };
          if (!admitsRemoteBridgeMethod(method, liveMode(), options?.preApproved)) return refuse("This client no longer has permission for this operation.");
          return input.bridge(method, params, caller, signal, { ...options, liveMode });
        },
        client,
        signal: input.signal,
        access,
        port: input.access,
        sleep: input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
        now: input.now ?? Date.now,
      };
      try {
        const result = await callTool(name, args.data, ctx);
        if (input.signal.aborted || !input.stillLive()) return revoked();
        return rpcResult(id, result, isModern);
      } catch (error) {
        if (input.signal.aborted || !input.stillLive()) return revoked();
        if (error instanceof ToolRefusal) return rpcResult(id, toolText(error.message, true), isModern);
        return rpcResult(id, toolText(bridgeMessage(error) ?? "Orvlet could not do that.", true), isModern);
      }
    }
    default:
      return rpcError(id, -32601, "Method not found.");
  }
}
