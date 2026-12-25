// The SDK host-control methods of the ACP router (specs/sdk-host-control.md): steering, context
// usage, capabilities, effective configuration, runtime MCP control, the task tree and deferred
// tool decisions. Each handler validates its parameters and calls the session; the router owns the
// connection state and dispatches here by method name.
import { resolve } from "node:path";
import type { McpServerConfig } from "@orvlet/contracts";
import type { AcpConnection } from "./connection.js";
import { requireDirectory } from "./directories.js";
import type { HookRegistration } from "@orvlet/core";
import type { AcpInlineConfig } from "./inline-config.js";
import { acpIsolation, type AcpIsolation, type EffectiveConfiguration } from "./introspection.js";
import { clientMcpServerName, toMcpServerConfig } from "./mcp-servers.js";
import {
  AcpError,
  AcpErrorCode,
  contextUsageParamsSchema,
  decideDeferredParamsSchema,
  effectiveSettingsParamsSchema,
  mcpAddServerParamsSchema,
  mcpCallToolParamsSchema,
  mcpNamedParamsSchema,
  mcpReadResourceParamsSchema,
  mcpSetEnabledParamsSchema,
  mcpSetTimeoutParamsSchema,
  mcpToolPolicyParamsSchema,
  parseParams,
  sessionIdParamsSchema,
  handoffCheckpointsParamsSchema,
  resumeHandoffCheckpointParamsSchema,
  snapshotExportParamsSchema,
  snapshotImportParamsSchema,
  steerParamsSchema,
} from "./protocol.js";
import { acpSdkHooks, createSdkHookRegistrations } from "./sdk-hooks.js";
import type { AcpSession } from "./session.js";
import { parseTaskEventsMeta, type TaskTrackerOptions } from "./task-tree.js";
import { buildAcpV135SubagentRecordFromTask, parseAcpSessionWorkspaceIdentity } from "./v135.js";

/** What these handlers need of the agent's dependencies. */
export interface SdkMethodDeps {
  connection: Pick<AcpConnection, "request">;
  readMcpConfiguration: (
    workingDirectory: string,
  ) => Promise<{ servers: Record<string, McpServerConfig>; enabled: boolean }>;
  /** Session snapshots for SDK session stores (specs/sdk-session-storage.md). */
  exportSession: (sessionId: string, cwd: string) => Promise<unknown>;
  importSession: (cwd: string, snapshot: unknown) => Promise<{ imported: boolean }>;
  /** Handoff checkpoints (specs/agent-handoff-checkpoints.md). */
  listHandoffCheckpoints?: (cwd: string) => Promise<unknown[]>;
  resumeHandoffCheckpoint?: (cwd: string, source: { sessionId?: string; file?: string }, applyWorkspaceChanges: boolean) => Promise<unknown>;
  /** The merged settings of a folder without starting a session (row 1910); redacted. */
  readEffectiveSettings?: (cwd: string) => Promise<unknown>;
  /** Slash commands and subagents available in a folder (row 1910). */
  readWorkspaceCapabilities?: (cwd: string) => Promise<{ commands: unknown[]; subagents: unknown[] }>;
  /**
   * What the project's permission rules say about an MCP tool call made through the control surface
   * (`_orvlet/mcp/call_tool`): the same rules the settings inspector applies.
   */
  checkMcpCall?: (
    cwd: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ behavior: "allow" | "deny" | "ask"; message?: string }>;
}

export interface SdkMethodContext {
  deps: SdkMethodDeps;
  requireSession(sessionId: string): AcpSession;
  /** What each open session was isolated to (row 1902). */
  isolations: ReadonlyMap<string, AcpIsolation | undefined>;
}

/** Built-in server names a program cannot take (the same set the session/new merge reserves). */
const RESERVED_MCP_SERVER_NAMES = new Set(["node_repl", "apple_data", "computer-use", "computer_use"]);

/** Method name to handler member. */
export const SDK_METHODS = {
  "_orvlet/session/steer": "steer",
  "_orvlet/session/context_usage": "contextUsage",
  "_orvlet/session/capabilities": "capabilities",
  "_orvlet/session/effective_configuration": "effectiveConfiguration",
  "_orvlet/settings/effective": "effectiveSettings",
  "_orvlet/mcp/status": "mcpStatus",
  "_orvlet/mcp/add": "mcpAdd",
  "_orvlet/mcp/remove": "mcpRemove",
  "_orvlet/mcp/reconnect": "mcpReconnect",
  "_orvlet/mcp/set_enabled": "mcpSetEnabled",
  "_orvlet/mcp/set_timeout": "mcpSetTimeout",
  "_orvlet/mcp/set_tool_policy": "mcpSetToolPolicy",
  "_orvlet/mcp/call_tool": "mcpCallTool",
  "_orvlet/mcp/read_resource": "mcpReadResource",
  "_orvlet/session/tasks": "taskTree",
  "_orvlet/session/deferred": "deferredCalls",
  "_orvlet/session/decide_deferred": "decideDeferred",
  "_orvlet/session/export": "exportSession",
  "_orvlet/session/import": "importSession",
  "_orvlet/session/handoff_checkpoints": "handoffCheckpoints",
  "_orvlet/session/resume_handoff_checkpoint": "resumeHandoffCheckpoint",
} as const;

export class AcpSdkMethods {
  constructor(private readonly ctx: SdkMethodContext) {}

  handles(method: string): method is keyof typeof SDK_METHODS {
    return Object.hasOwn(SDK_METHODS, method);
  }

  dispatch(method: keyof typeof SDK_METHODS, params: unknown): Promise<unknown> {
    return this[SDK_METHODS[method]](params);
  }

  async steer(params: unknown) {
    const request = parseParams(steerParamsSchema, params);
    return this.ctx.requireSession(request.sessionId).steer(request.text, request.expectedTurnId);
  }

  async contextUsage(params: unknown) {
    const request = parseParams(contextUsageParamsSchema, params);
    return this.ctx.requireSession(request.sessionId).sdk.contextUsage(request.mode);
  }

  async capabilities(params: unknown) {
    const request = parseParams(sessionIdParamsSchema, params);
    const session = this.ctx.requireSession(request.sessionId);
    const workspace = (await this.ctx.deps.readWorkspaceCapabilities?.(session.cwd)) ?? { commands: [], subagents: [] };
    return { ...(await session.sdk.capabilities()), ...workspace };
  }

  async effectiveConfiguration(params: unknown): Promise<EffectiveConfiguration> {
    const request = parseParams(sessionIdParamsSchema, params);
    const session = this.ctx.requireSession(request.sessionId);
    return session.sdk.effectiveConfiguration(this.ctx.isolations.get(session.id));
  }

  async effectiveSettings(params: unknown) {
    const request = parseParams(effectiveSettingsParamsSchema, params);
    if (!this.ctx.deps.readEffectiveSettings)
      throw new AcpError(AcpErrorCode.InternalError, "This agent cannot read the effective settings.");
    const cwd = await requireDirectory(request.cwd);
    return { cwd, ...((await this.ctx.deps.readEffectiveSettings(cwd)) as object) };
  }

  async mcpStatus(params: unknown) {
    const request = parseParams(sessionIdParamsSchema, params);
    return { servers: await this.ctx.requireSession(request.sessionId).sdk.mcpControl("status", []) };
  }

  async mcpAdd(params: unknown) {
    const request = parseParams(mcpAddServerParamsSchema, params);
    const session = this.ctx.requireSession(request.sessionId);
    const configuration = await this.ctx.deps.readMcpConfiguration(session.cwd);
    if (!configuration.enabled)
      throw new AcpError(AcpErrorCode.InvalidRequest, "MCP is turned off in the Orvlet configuration.", { reason: "refused" });
    const name = clientMcpServerName(request.server.name);
    if (RESERVED_MCP_SERVER_NAMES.has(name))
      throw new AcpError(AcpErrorCode.InvalidRequest, `The server name "${name}" is reserved by Orvlet.`, { reason: "refused" });
    return { server: await session.sdk.mcpControl("addServer", [name, toMcpServerConfig(request.server)]) };
  }

  async mcpRemove(params: unknown) {
    const request = parseParams(mcpNamedParamsSchema, params);
    await this.ctx.requireSession(request.sessionId).sdk.mcpControl("removeServer", [request.name]);
    return {};
  }

  async mcpReconnect(params: unknown) {
    const request = parseParams(mcpNamedParamsSchema, params);
    return { server: await this.ctx.requireSession(request.sessionId).sdk.mcpControl("reconnectServer", [request.name]) };
  }

  async mcpSetEnabled(params: unknown) {
    const request = parseParams(mcpSetEnabledParamsSchema, params);
    return { server: await this.ctx.requireSession(request.sessionId).sdk.mcpControl("setEnabled", [request.name, request.enabled]) };
  }

  async mcpSetTimeout(params: unknown) {
    const request = parseParams(mcpSetTimeoutParamsSchema, params);
    return { server: await this.ctx.requireSession(request.sessionId).sdk.mcpControl("setTimeout", [request.name, request.timeoutMs]) };
  }

  async mcpSetToolPolicy(params: unknown) {
    const request = parseParams(mcpToolPolicyParamsSchema, params);
    return {
      server: await this.ctx.requireSession(request.sessionId).sdk.mcpControl("setToolPolicy", [request.server, request.tool, request.policy]),
    };
  }

  async mcpReadResource(params: unknown) {
    const request = parseParams(mcpReadResourceParamsSchema, params);
    return await this.ctx.requireSession(request.sessionId).sdk.mcpControl("readResource", [request.server, request.uri]);
  }

  /**
   * A tool call made by the program itself. It follows the rules of a model's call: a project deny
   * rule refuses it, an allow rule runs it, and anything else asks the client (Run once or Cancel).
   */
  async mcpCallTool(params: unknown) {
    const request = parseParams(mcpCallToolParamsSchema, params);
    const session = this.ctx.requireSession(request.sessionId);
    const resolved = (await session.sdk.mcpControl("resolveTool", [request.server, request.tool])) as { modelName: string };
    const verdict = (await this.ctx.deps.checkMcpCall?.(session.cwd, resolved.modelName, request.arguments)) ?? { behavior: "ask" as const };
    if (verdict.behavior === "deny")
      throw new AcpError(AcpErrorCode.InvalidRequest, verdict.message ?? "A project rule refuses this call.", { reason: "denied_by_rule" });
    if (verdict.behavior !== "allow") {
      const answer = await this.ctx.deps.connection.request("session/request_permission", {
        sessionId: session.id,
        toolCall: {
          toolCallId: `mcp_call_${Math.random().toString(36).slice(2, 12)}`,
          title: `Use “${request.tool}” from ${request.server}`,
          kind: "other",
          status: "pending",
          rawInput: request.arguments,
        },
        options: [
          { optionId: "allow", name: "Run once", kind: "allow_once" },
          { optionId: "deny", name: "Cancel", kind: "reject_once" },
        ],
        _meta: {
          "orvlet/permission": {
            toolName: resolved.modelName,
            reason: "A program asked to call this tool directly.",
            mcpServer: request.server,
            suggestedRules: [],
            hints: { declineByDefault: false, allowAlways: false, editableInput: false },
          },
        },
      });
      const outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
      if (answer.error || outcome?.outcome !== "selected" || outcome.optionId !== "allow")
        throw new AcpError(AcpErrorCode.InvalidRequest, "The call was not approved.", { reason: "not_approved" });
    }
    return await session.sdk.mcpControl("callTool", [request.server, request.tool, request.arguments]);
  }

  async exportSession(params: unknown) {
    const request = parseParams(snapshotExportParamsSchema, params);
    return { snapshot: await this.ctx.deps.exportSession(request.sessionId, resolve(request.cwd)) };
  }

  async importSession(params: unknown) {
    const request = parseParams(snapshotImportParamsSchema, params);
    const cwd = await requireDirectory(request.cwd);
    return await this.ctx.deps.importSession(cwd, request.snapshot);
  }

  async handoffCheckpoints(params: unknown) {
    const request = parseParams(handoffCheckpointsParamsSchema, params);
    if (!this.ctx.deps.listHandoffCheckpoints)
      throw new AcpError(AcpErrorCode.InternalError, "This agent does not keep handoff checkpoints.");
    const cwd = await requireDirectory(request.cwd);
    return { checkpoints: await this.ctx.deps.listHandoffCheckpoints(cwd) };
  }

  async resumeHandoffCheckpoint(params: unknown) {
    const request = parseParams(resumeHandoffCheckpointParamsSchema, params);
    if (!this.ctx.deps.resumeHandoffCheckpoint)
      throw new AcpError(AcpErrorCode.InternalError, "This agent does not keep handoff checkpoints.");
    const cwd = await requireDirectory(request.cwd);
    return await this.ctx.deps.resumeHandoffCheckpoint(cwd, {
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.file ? { file: request.file } : {}),
    }, request.applyWorkspaceChanges === true);
  }

  async taskTree(params: unknown) {
    const request = parseParams(sessionIdParamsSchema, params);
    const session = this.ctx.requireSession(request.sessionId);
    const tasks = await session.sdk.taskTree();
    const subagents = tasks.flatMap((task) => {
      const record = buildAcpV135SubagentRecordFromTask(task, {
        parentSessionId: session.id,
        workingDirectory: session.cwd,
        ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
      });
      return record ? [record] : [];
    });
    return { tasks, subagents };
  }

  async deferredCalls(params: unknown) {
    const request = parseParams(sessionIdParamsSchema, params);
    return { calls: await this.ctx.requireSession(request.sessionId).sdk.deferredToolCalls() };
  }

  async decideDeferred(params: unknown) {
    const request = parseParams(decideDeferredParamsSchema, params);
    return {
      call: await this.ctx.requireSession(request.sessionId).sdk.decideDeferred(request.toolCallId, {
        decision: request.decision,
        ...(request.message ? { message: request.message } : {}),
      }),
    };
  }
}

/** The SDK parts of `session/new`, `session/load` and `session/resume` (`_meta.orvlet`). */
export interface SdkSessionRequest {
  isolation?: AcpIsolation;
  hooks: ReturnType<typeof acpSdkHooks>;
  /** A PreToolUse hook's `defer` stops the run at the call (row 1828). */
  deferToolDecisions: boolean;
  taskEvents?: TaskTrackerOptions;
  workspaceIdentity?: string;
}

export const NO_SDK_REQUEST: SdkSessionRequest = { hooks: { hooks: [], hookEvents: false }, deferToolDecisions: false };

export function sdkSessionRequest(
  meta: Record<string, unknown> | null | undefined,
  fallbackWorkspaceIdentity?: string,
): SdkSessionRequest {
  const isolation = acpIsolation(meta);
  const taskEvents = parseTaskEventsMeta(meta);
  const orvlet = meta?.orvlet;
  const parsedIdentity = parseAcpSessionWorkspaceIdentity(meta);
  if (!parsedIdentity.ok) throw new AcpError(AcpErrorCode.InvalidParams, parsedIdentity.message);
  const fallback = fallbackWorkspaceIdentity?.trim();
  const workspaceIdentity = parsedIdentity.value ?? (fallback || undefined);
  return {
    ...(isolation ? { isolation } : {}),
    hooks: acpSdkHooks(meta),
    deferToolDecisions: typeof orvlet === "object" && orvlet !== null && (orvlet as Record<string, unknown>).deferToolDecisions === true,
    ...(taskEvents ? { taskEvents } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
}

/** One runtime hook registration per declared SDK hook; each run asks the client for its answer. */
export function sdkHookRegistrations(
  connection: Pick<AcpConnection, "request">,
  binding: { session?: { id: string } },
  hooks: Parameters<typeof createSdkHookRegistrations>[0],
): HookRegistration[] {
  return createSdkHookRegistrations(hooks, async ({ hookId, event, input, signal }) => {
    const sessionId = binding.session?.id;
    if (!sessionId) return undefined;
    const answer = await connection.request("_orvlet/hook/invoke", { sessionId, hookId, event, input }, signal);
    if (answer.error) throw new Error(answer.error.message);
    return answer.result;
  });
}

/** Applies the SDK parts to a started session: hook events, the task tree, in-code subagents. */
export function applySdkSession(session: AcpSession, sdk: SdkSessionRequest, inline: AcpInlineConfig | undefined): void {
  session.sdk.hookEvents = sdk.hooks.hookEvents;
  if (sdk.taskEvents) session.sdk.enableTaskEvents(sdk.taskEvents);
  session.sdk.inlineSubagents = (inline?.agents ?? []).map((agent) => ({
    name: agent.name,
    skills: agent.skills ?? "inherit",
    skipInstructions: agent.skipInstructions === true,
  }));
}
