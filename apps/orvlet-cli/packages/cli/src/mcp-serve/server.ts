// `orvlet mcp serve` (specs/mcp-server-mode.md): the MCP tools another app sees. Each call becomes
// one request to the running Orvlet app over the local bridge; this process decides nothing about
// permissions. Starting a task needs the user's confirmation in Orvlet, and every tool the task
// runs is approved in Orvlet.
import { randomBytes } from "node:crypto";
import { INVALID_PARAMS, McpServer, type CallToolResult, type Server, type Tool } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { exceedsMcpToolInputElements, MCP_MAX_TOOL_INPUT_ELEMENTS } from "@orvlet/shared";
import {
  MCP_BRIDGE_MAX_KNOWLEDGE_QUERY_CHARS, MCP_BRIDGE_MAX_KNOWLEDGE_RESULTS, mcpBridgeParamsSchemas,
  type McpBridgeClientInfo, type McpBridgeMethod, type McpBridgeParams, type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import { McpBridgeClientError } from "./bridge-client.js";
import { knowledgeResult, readHandoffSnapshot, TOOL_SEARCH_KNOWLEDGE } from "./core-tool-helpers.js";
import { describeTask } from "./task-view.js";
import { PROJECT_TOOLS, projectInputSchemas, runProjectTool, type ProjectToolResult } from "./project-tools.js";
import { runTaskFolderTool, TASK_FOLDER_TOOLS, taskFolderInputSchemas } from "./task-folder-tools.js";
import { ISSUE_TOOLS, isIssueToolName, issueInputSchemas, runIssueTool } from "./issue-tools.js";
import {
  taskControlInputSchemas, runTaskControlTool, TOOL_MOVE_TASK, TOOL_DRAIN_TASK_QUEUE, TOOL_INTERRUPT_TASK,
  TOOL_READ_TASK_QUEUE, TOOL_SEARCH_TASKS, TOOL_SET_TASK_CONFIG, TOOL_UPDATE_TASK,
} from "./task-control-tools.js";
import { runUsageTool, TOOL_GET_USAGE, TOOL_LIST_MODELS, usageInputSchemas } from "./usage-tools.js";
import { TOOL_REQUEST_SECRET, requestSecretInputSchema, requestSecretThroughBridge, type RequestSecretInput } from "./secret-tool.js";
import { VISUAL_REPLY_TOOLS, runVisualReplyTool, visualReplyInputSchemas } from "./visual-reply-tools.js";
import { filterPrCiTools, isPrCiToolName, prCiInputSchemas, runPrCiTool } from "./pr-ci-tools.js";
import { DEVICE_TOOLS, deviceInputSchemas, isDeviceToolName, runDeviceTool } from "./device-tools.js";
import { isThemeToolName, runThemeTool, THEME_TOOLS, themeInputSchemas } from "./theme-tools.js";
import { runTypedOutputTool, TOOL_SEND_TASK, typedOutputInputSchemas } from "./typed-output-tools.js";
import {
  MAX_WAIT_SECONDS,
  ORVLET_MCP_INSTRUCTIONS,
  TOOL_GET_TASK,
  TOOL_LIST_TASKS,
  TOOL_LIST_WORKSPACES,
  TOOL_READ_TRANSCRIPT,
  TOOL_START_TASK,
} from "./core-tool-definitions.js";
import { ORCHESTRATOR_TOOLS, isOrchestratorToolName, orchestratorInputSchemas, runOrchestratorTool, type BackgroundWaitHandler } from "./orchestrator-tools.js";
import { ENVIRONMENT_TOOLS, createLocalEnvironmentBackend, environmentInputSchemas, isEnvironmentToolName, runEnvironmentTool, type EnvironmentCallerMode, type EnvironmentToolsBackend } from "./environment-tools.js";
import { PARITY_LEDGER_TOOLS, isParityLedgerToolName, parityLedgerInputSchemas, runParityLedgerTool } from "./parity-ledger-tools.js";
import { LIVE_DELIVERY_TOOLS, LiveDeliverySessionTracker, isLiveDeliveryToolName, liveDeliveryInputSchemas, runLiveDeliveryTool } from "./live-delivery-tools.js";
import type { IParityLedgerService } from "@orvlet/services";
import { McpToolExposure, TOOL_SEARCH_NAME, toolSearchInputSchema, type ToolSearchInput } from "./tool-exposure.js";
import { workflowTools } from "./workflow-tools.js";

export const ORVLET_MCP_SERVER_NAME = "orvlet";
const WAIT_POLL_MS = 2_000;
const CAPABILITIES_CACHE_MS = 5_000;

export type McpBridgeCaller = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

export interface OrvletMcpServerDeps {
  bridge: McpBridgeCaller;
  version: string;
  /** A scoped tool allowlist (row 3100); absent offers every tool this server supports. */
  tools?: readonly string[];
  /** Row 3178: serve only this snapshot of one task's omitted messages through read_transcript; no bridge call is made. */
  transcriptFile?: string;
  /** The label bridge calls carry; absent uses the MCP client's self-reported name. */
  label?: string;
  /** True when serving a delegated subagent; hides and refuses PR watch tools (specs/agent-pr-ci-mcp-tools.md). */
  isSubagent?: boolean;
  /** WS-2A: expose a compact core catalog + `tool_search` and unlock tools per session via `tools/list_changed`. */
  progressive?: boolean;
  /** Optional default workspace key and task id for PR/CI tools when omitted by the caller. */
  defaultWorkspace?: string;
  defaultTaskId?: string;
  /** Diagnostics only (stderr); never receives the token or bridge file contents. */
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Optional injected backend for `environment_read` / `environment_preferences_update` (row 3301). */
  environment?: EnvironmentToolsBackend;
  /** Optional injected caller mode for `environment_preferences_update` authorization (row 3301). */
  callerMode?: EnvironmentCallerMode;
  /** Optional injected background waiter for `background_wait` (row 3301). */
  backgroundWait?: BackgroundWaitHandler;
  /** Authenticated workspace-bound workflow owner supplied by the host. */
  workflowEngine?: Parameters<typeof workflowTools>[0];
  /** Optional injected single-owner Project Parity Ledger service (row 3433). */
  parityLedger?: IParityLedgerService;
  /** Optional injected single-owner Live-Delivery session tracker (row 3434 Wave 2). */
  liveDelivery?: LiveDeliverySessionTracker;
  /** Optional pre-loaded SEP-2640 skills catalog (`--skills-dir`, specs/mcp-skills-extension.md). */
  skillsCatalog?: SkillCatalog;
}

const inputSchemas = {
  ...projectInputSchemas,
  ...taskFolderInputSchemas,
  ...issueInputSchemas,
  list_workspaces: z.object({}).strict(),
  ...typedOutputInputSchemas,
  list_tasks: z.object({ workspace: z.string().trim().min(1).max(4096).optional() }).strict(),
  get_task: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(0),
    })
    .strict(),
  read_transcript: z.object({ task_id: z.string().trim().min(1).max(512) }).strict(),
  // Row 3176 (specs/mcp-server-mode.md "Controlling a task from another app"): the same limits as the bridge methods.
  ...taskControlInputSchemas,
  ...usageInputSchemas,
  search_knowledge: z
    .object({
      query: z.string().trim().min(1).max(MCP_BRIDGE_MAX_KNOWLEDGE_QUERY_CHARS),
      limit: z.number().int().min(1).max(MCP_BRIDGE_MAX_KNOWLEDGE_RESULTS).default(10),
    })
    .strict(),
  // Row 3127 (specs/agent-secret-requests.md): the same limits as the bridge method and the in-app tool.
  request_secret: requestSecretInputSchema,
  // WS-1C (specs/visual-replies.md): two-stage visual reply verification and inline publishing.
  ...visualReplyInputSchemas,
  // WS-1A (specs/agent-pr-ci-mcp-tools.md): 18-tool Agent PR, CI, stack-merge & review-guide toolkit.
  ...prCiInputSchemas,
  // WS-2A (specs/mcp-server-mode.md): progressive tool_search, send_to_user, staged attachments & queue item ops.
  ...orchestratorInputSchemas,
  [TOOL_SEARCH_NAME]: toolSearchInputSchema,
  // WS-2F (specs/device-tools.md): 4-tool Local Device Panel MCP toolkit.
  ...deviceInputSchemas,
  // WS-2E (specs/themes.md): live theme restyling (theme_read, theme_set).
  ...themeInputSchemas,
  // Row 3301 (specs/mcp-server-mode.md): environment identity & preferences control tools.
  ...environmentInputSchemas,
  // Row 3433 (specs/project-parity-ledger.md): workspace-scoped Project Parity Ledger tools.
  ...parityLedgerInputSchemas,
  // Row 3434 Wave 2 (specs/qwen-execution-hardening.md §16): Live-Delivery milestone & steering tools.
  ...liveDeliveryInputSchemas,
} as const;

type ToolName = keyof typeof inputSchemas;

function isToolName(name: string): name is ToolName {
  return Object.hasOwn(inputSchemas, name);
}

function invalidParams(message: string): never {
  throw Object.assign(new Error(message), { code: INVALID_PARAMS });
}

function jsonResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>,
  };
}

export { knowledgeResult } from "./core-tool-helpers.js";

function jsonOrError(result: ProjectToolResult): CallToolResult {
  return "error" in result ? errorResult(result.error) : jsonResult(result.value);
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export { describeTask } from "./task-view.js";

function toolList(knowledgeSearch: boolean, isSubagent = false): Tool[] {
  return [
    TOOL_LIST_WORKSPACES, TOOL_START_TASK, TOOL_SEND_TASK, TOOL_LIST_TASKS, TOOL_GET_TASK, TOOL_SEARCH_TASKS, TOOL_READ_TRANSCRIPT,
    TOOL_INTERRUPT_TASK, TOOL_UPDATE_TASK, TOOL_SET_TASK_CONFIG, TOOL_READ_TASK_QUEUE, TOOL_MOVE_TASK, TOOL_DRAIN_TASK_QUEUE,
    TOOL_LIST_MODELS, TOOL_GET_USAGE, ...PROJECT_TOOLS, ...TASK_FOLDER_TOOLS, ...ISSUE_TOOLS, ...(knowledgeSearch ? [TOOL_SEARCH_KNOWLEDGE] : []),
    TOOL_REQUEST_SECRET, ...VISUAL_REPLY_TOOLS, ...THEME_TOOLS, ...filterPrCiTools(isSubagent),
    ...ORCHESTRATOR_TOOLS, ...DEVICE_TOOLS, ...ENVIRONMENT_TOOLS, ...PARITY_LEDGER_TOOLS, ...LIVE_DELIVERY_TOOLS,
  ];
}

function scopedTools(tools: readonly Tool[], allowed: readonly string[] | undefined): Tool[] {
  if (allowed === undefined) return [...tools];
  const names = new Set(allowed);
  return tools.filter((tool) => names.has(tool.name));
}

export function createOrvletMcpServer(deps: OrvletMcpServerDeps): Server {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const environmentBackend = deps.environment ?? createLocalEnvironmentBackend({ version: deps.version });
  const liveDelivery = deps.liveDelivery ?? new LiveDeliverySessionTracker({ now });
  const progressive = deps.progressive === true;
  const exposure = progressive ? new McpToolExposure() : null;
  const workflows = new Map(
    (deps.workflowEngine ? workflowTools(deps.workflowEngine) : []).map(
      ({ handler, schema, ...tool }) => [tool.name, { handler, schema, tool }],
    ),
  );
  const ownerId = randomBytes(16).toString("hex");
  const mcpServer = new McpServer(
    { name: ORVLET_MCP_SERVER_NAME, version: deps.version },
    { instructions: ORVLET_MCP_INSTRUCTIONS },
  );
  const server = mcpServer.server;
  server.registerCapabilities({ tools: progressive ? { listChanged: true } : {} });
  deps.skillsCatalog?.attach(mcpServer);
  const clientInfo = (): McpBridgeClientInfo => {
    if (deps.label) return { name: deps.label.slice(0, 100), version: "" };
    const reported = server.getClientVersion();
    return {
      name: (reported?.name ?? "unknown").slice(0, 100),
      version: (reported?.version ?? "").slice(0, 50),
    };
  };
  let capabilities: { knowledgeSearch: boolean; at: number } | null = null;
  const knowledgeSearchAvailable = async (): Promise<boolean> => {
    if (capabilities && now() - capabilities.at < CAPABILITIES_CACHE_MS) return capabilities.knowledgeSearch;
    try {
      const result = await deps.bridge("capabilities", {}, clientInfo());
      capabilities = { knowledgeSearch: result.knowledgeSearch, at: now() };
    } catch {
      // Orvlet is not reachable: the knowledge tool is simply not offered.
      capabilities = { knowledgeSearch: false, at: now() };
    }
    return capabilities.knowledgeSearch;
  };

  const permittedTools = async (): Promise<Tool[]> =>
    scopedTools([
      ...toolList(await knowledgeSearchAvailable(), deps.isSubagent === true),
      ...Array.from(workflows.values(), ({ tool }) => tool),
    ], deps.tools);

  server.setRequestHandler("tools/list", async () => {
    const permitted = await permittedTools();
    const isModern = server.getNegotiatedProtocolVersion() === "2026-07-28";
    return {
      tools: exposure ? exposure.listVisible(permitted) : permitted,
      ...(isModern ? { ttlMs: exposure ? 0 : 30_000, cacheScope: "private" as const } : {}),
    };
  });

  server.setRequestHandler("tools/call", async (request) => {
    const name = request.params.name;
    const workflow = workflows.get(name);
    const builtInName = isToolName(name) ? name : undefined;
    const schema = workflow?.schema ?? (builtInName ? inputSchemas[builtInName] : undefined);
    if (!schema) invalidParams(`Unknown tool: ${name}`);
    if (name === TOOL_SEARCH_NAME) {
      if (!exposure) return errorResult("tool_search is only available in progressive mode (--progressive).");
    } else if (deps.tools && !deps.tools.includes(name)) {
      return errorResult(`This Orvlet connection does not offer ${name}.`);
    }
    if (exceedsMcpToolInputElements(request.params.arguments)) {
      invalidParams(
        `Invalid arguments for tool ${name}: arguments contain more than the maximum of ${MCP_MAX_TOOL_INPUT_ELEMENTS} elements`,
      );
    }
    const parsed = schema.safeParse(request.params.arguments ?? {});
    if (!parsed.success) invalidParams(`${name}: ${parsed.error.issues[0]?.message ?? "invalid arguments"}`);
    try {
      if (workflow) return await workflow.handler(parsed.data);
      return await runTool(builtInName!, parsed.data, clientInfo());
    } catch (error) {
      if (error instanceof McpBridgeClientError) {
        deps.log?.(`orvlet mcp serve: ${name} failed (${error.code})`);
        const suffix =
          name === "start_task" && (error.code === "not_running" || error.code === "unavailable")
            ? " Orvlet never approves anything on its own."
            : "";
        return errorResult(`${error.message}${suffix}`);
      }
      deps.log?.(`orvlet mcp serve: ${name} failed (internal)`);
      return errorResult("Orvlet could not do that.");
    }
  });

  async function runTool(name: ToolName, input: unknown, client: McpBridgeClientInfo): Promise<CallToolResult> {
    switch (name) {
      case "list_workspaces": {
        return jsonResult(await deps.bridge("workspaces.list", {}, client));
      }
      case "start_task": {
        const args = input as z.infer<(typeof inputSchemas)["start_task"]>;
        const params = mcpBridgeParamsSchemas["tasks.start"].parse({
          workspace: args.workspace,
          prompt: args.prompt,
          mode: args.mode,
          ...(args.output_schema ? { outputSchema: args.output_schema } : {}),
        });
        const started = await deps.bridge("tasks.start", params, client);
        return jsonResult({
          task_id: started.taskId,
          workspace: started.workspace,
          mode: args.mode,
          note: "The task runs in Orvlet. Follow it with get_task; approvals are answered by the user in Orvlet.",
        });
      }
      case "send_task":
        return jsonOrError(await runTypedOutputTool(name, input, client, deps.bridge));
      case "list_tasks": {
        const args = input as z.infer<(typeof inputSchemas)["list_tasks"]>;
        return jsonResult(await deps.bridge("tasks.list", args.workspace ? { workspace: args.workspace } : {}, client));
      }
      case "get_task": {
        const args = input as z.infer<(typeof inputSchemas)["get_task"]>;
        const deadline = now() + args.wait_seconds * 1_000;
        let read = await deps.bridge("tasks.read", { taskId: args.task_id }, client);
        while (read.task.status === "running" && now() + WAIT_POLL_MS <= deadline) {
          await sleep(WAIT_POLL_MS);
          read = await deps.bridge("tasks.read", { taskId: args.task_id }, client);
        }
        return jsonResult(describeTask(read.task));
      }
      case "read_transcript": {
        const args = input as z.infer<(typeof inputSchemas)["read_transcript"]>;
        if (deps.transcriptFile) return readHandoffSnapshot(deps.transcriptFile, args.task_id);
        const { task } = await deps.bridge("tasks.read", { taskId: args.task_id }, client);
        return jsonResult({ task_id: task.taskId, title: task.title, status: task.status, older_items_omitted: task.olderItemsOmitted, items: task.items });
      }
      // Row 3176 (specs/mcp-server-mode.md "Controlling a task from another app"): reads, and the
      // writes the user confirms in Orvlet; Main answers refused when the user declines.
      case "search_tasks": case "read_task_queue": case "interrupt_task": case "update_task":
      case "set_task_config": case "move_task": case "drain_task_queue":
        return jsonOrError(await runTaskControlTool(name, input, client, deps.bridge));
      case "read_project": case "create_project": case "clone_project": case "update_project": case "delete_project":
        return jsonOrError(await runProjectTool(name, input, client, deps.bridge));
      case "list_task_folders": case "create_task_folder":
        return jsonOrError(await runTaskFolderTool(name, input, client, deps.bridge));
      case "list_models": case "get_usage":
        return jsonOrError(await runUsageTool(name, input, client, deps.bridge));
      case "search_knowledge": {
        const args = input as z.infer<(typeof inputSchemas)["search_knowledge"]>;
        if (!(await knowledgeSearchAvailable())) {
          return errorResult("Knowledge search is not available in this Orvlet.");
        }
        const found = await deps.bridge("knowledge.search", { query: args.query, limit: args.limit }, client);
        return knowledgeResult(args.query, found.results);
      }
      // Row 3127 (specs/agent-secret-requests.md): the user answers a private card in Orvlet; this call
      // just carries the request and returns what the store allowed the agent to see. The value never
      // travels over the bridge.
      case "request_secret":
        return jsonResult(await requestSecretThroughBridge(deps.bridge, input as RequestSecretInput, client));
      case "html_preview":
      case "html_render":
        return await runVisualReplyTool(name, input, client, deps.bridge);
      case TOOL_SEARCH_NAME: {
        const result = exposure!.search(await permittedTools(), input as ToolSearchInput);
        if (result.newly_unlocked.length > 0) {
          await server.sendToolListChanged().catch(() => undefined);
        }
        return jsonResult(result);
      }
      default:
        if (isOrchestratorToolName(name)) {
          return jsonOrError(
            await runOrchestratorTool(name, input, client, deps.bridge, {
              ownerId,
              ...(deps.defaultTaskId ? { defaultTaskId: deps.defaultTaskId } : {}),
              ...(deps.defaultWorkspace ? { defaultWorkspace: deps.defaultWorkspace } : {}),
              sleep,
              now,
              ...(deps.backgroundWait ? { backgroundWait: deps.backgroundWait } : {}),
            }),
          );
        }
        if (isEnvironmentToolName(name)) {
          return jsonOrError(
            await runEnvironmentTool(name, input, client, deps.bridge, {
              backend: environmentBackend,
              ...(deps.defaultTaskId ? { defaultTaskId: deps.defaultTaskId } : {}),
              ...(deps.isSubagent ? { isSubagent: true } : {}),
              ...(deps.callerMode ? { callerMode: deps.callerMode } : {}),
            }),
          );
        }
        if (isIssueToolName(name)) return jsonOrError(await runIssueTool(name, input, client, deps.bridge));
        if (isPrCiToolName(name)) return jsonOrError(await runPrCiTool(name, input, client, deps.bridge, deps));
        if (isDeviceToolName(name)) return await runDeviceTool(name, input, client, deps.bridge);
        if (isThemeToolName(name)) return jsonOrError(await runThemeTool(name, input, client, deps.bridge, deps));
        if (isParityLedgerToolName(name)) {
          return jsonOrError(
            await runParityLedgerTool(name, input, {
              ...(deps.parityLedger ? { service: deps.parityLedger } : {}),
              ...(deps.defaultWorkspace ? { defaultWorkspace: deps.defaultWorkspace } : {}),
              ...(deps.isSubagent ? { isSubagent: true } : {}),
              ...(deps.callerMode ? { callerMode: deps.callerMode } : {}),
            }),
          );
        }
        if (isLiveDeliveryToolName(name)) {
          return jsonOrError(runLiveDeliveryTool(name, input, liveDelivery));
        }
        return errorResult(`Unknown tool: ${String(name)}`);
    }
  }

  return server;
}
