// The MCP tool inspector in Settings (specs/mcp-server-mode.md, "Part 2: MCP tool inspector"): list
// what an already connected server offers, and run one tool call by hand under the project's rules.
// Inspecting never starts a connection. A deny rule refuses the call, an allow rule runs it, and
// anything else needs the user's confirmation (`confirmed: true`). Arguments and results are never
// logged.

import type { Logger, McpPort } from "@orvlet/contracts";
import {
  admitMcpToolDefinition,
  estimateToolSchemaTokens,
  mcpDefinitionRefusal,
  projectDenyReason,
  testToolCallAgainstPermissionRules,
  toMcpToolName,
} from "@orvlet/core";
import {
  isAppleDataAlwaysAskTool,
  MCP_APPS_PAGE_MAX_APPS,
  MCP_INSPECT_MAX_RESULT_TEXT_CHARS,
  orvletMcpAppPageCallToolParamsSchema,
  orvletMcpAppPageReadResourceParamsSchema,
  orvletMcpInspectCallToolParamsSchema,
  orvletMcpInspectParamsSchema,
  orvletMcpListAppsParamsSchema,
  type OrvletMcpAppReadResourceResult,
  type OrvletMcpInspectCallToolResult,
  type OrvletMcpInspectResult,
  type OrvletMcpListAppsResult,
} from "@orvlet/shared";
import { mcpAppResourceFromContents } from "./mcp-apps/mcp-app-operations.js";
import { projectIdFromDirectory } from "../app/paths.js";
import { ProtocolRequestError, parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

const NOT_CONNECTED = "This server is not connected. Refresh the list and try again.";

function clip(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (capStrings(value) as Record<string, unknown>)
    : undefined;
}

async function requireConnected(context: OrvletProtocolAgentServerContext, serverName: string): Promise<McpPort> {
  const mcpPort = context.deps.mcpPort;
  if (!mcpPort) throw new ProtocolRequestError(-32003, "MCP is not available in this agent.");
  const status = (await mcpPort.status())[serverName];
  if (status?.status !== "connected") throw new ProtocolRequestError(-32004, NOT_CONNECTED);
  return mcpPort;
}

export async function inspectMcpServerOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpInspectResult> {
  const params = parseParams(orvletMcpInspectParamsSchema, rawParams);
  const mcpPort = await requireConnected(context, params.serverName);
  const tools = (await mcpPort.listTools())
    .filter((tool) => tool.serverName === params.serverName)
    .map((tool) => {
      const admission = admitMcpToolDefinition(tool);
      return {
        name: tool.toolName,
        ...optional("title", clip(tool.title, 512)),
        ...optional("description", clip(tool.description, 20_000)),
        inputSchema: asObject(tool.inputSchema) ?? { type: "object" },
        ...optional("outputSchema", asObject(tool.outputSchema)),
        ...optional("annotations", asObject(tool.annotations)),
        definitionScan: {
          flagged: admission.scan.flagged,
          signals: admission.scan.signals.slice(0, 20),
          fields: admission.scan.fields.slice(0, 200).map((field) => ({
            field: clip(field.field, 512)!,
            signals: field.signals.slice(0, 20),
          })),
          definitionHash: admission.scan.definitionHash,
          exposed: admission.overridden,
          staleOverride:
            tool.flaggedDefinitionOverride !== undefined &&
            tool.flaggedDefinitionOverride !== admission.scan.definitionHash,
        },
        ...(tool.definitionChange ? { definitionChange: tool.definitionChange } : {}),
        alwaysLoad: {
          active: tool.alwaysLoad === true,
          serverFlag: tool.serverAlwaysLoad === true,
          schemaTokens: estimateToolSchemaTokens({
            name: tool.name ?? tool.toolName,
            description: tool.description ?? "",
            inputSchema: asObject(tool.inputSchema) ?? { type: "object" },
          } as Parameters<typeof estimateToolSchemaTokens>[0]),
        },
      };
    });

  const errors: OrvletMcpInspectResult["errors"] = [];
  let resourcesSupported = false;
  let resources: OrvletMcpInspectResult["resources"] = [];
  let resourceTemplates: OrvletMcpInspectResult["resourceTemplates"] = [];
  if (mcpPort.listResourceServers && mcpPort.listResources) {
    resourcesSupported = (await mcpPort.listResourceServers()).includes(params.serverName);
    if (resourcesSupported) {
      const listing = await mcpPort.listResources({ serverName: params.serverName });
      resources = listing.resources.slice(0, 2_000).map((resource) => ({
        uri: clip(resource.uri, 4096)!,
        ...optional("name", clip(resource.name, 512)),
        ...optional("title", clip(resource.title, 512)),
        ...optional("description", clip(resource.description, 4096)),
        ...optional("mimeType", clip(resource.mimeType, 256)),
      }));
      resourceTemplates = listing.templates.slice(0, 1_000).map((template) => ({
        uriTemplate: clip(template.uriTemplate, 4096)!,
        ...optional("name", clip(template.name, 512)),
        ...optional("title", clip(template.title, 512)),
        ...optional("description", clip(template.description, 4096)),
        ...optional("mimeType", clip(template.mimeType, 256)),
      }));
      for (const error of listing.errors.slice(0, 5)) errors.push({ part: "resources", error: clip(error.error, 1024)! });
    }
  }

  let promptsSupported = false;
  let prompts: OrvletMcpInspectResult["prompts"] = [];
  if (mcpPort.listPrompts) {
    try {
      const listing = await mcpPort.listPrompts({ serverName: params.serverName });
      promptsSupported = listing.supported;
      prompts = listing.prompts.slice(0, 1_000).map((prompt) => ({
        name: clip(prompt.name, 512)!,
        ...optional("title", clip(prompt.title, 512)),
        ...optional("description", clip(prompt.description, 4096)),
        ...optional(
          "arguments",
          prompt.arguments?.slice(0, 200).map((argument) => ({
            name: clip(argument.name, 512)!,
            ...optional("description", clip(argument.description, 4096)),
            ...optional("required", argument.required),
          })),
        ),
      }));
    } catch (error) {
      promptsSupported = true;
      errors.push({ part: "prompts", error: clip(error instanceof Error ? error.message : String(error), 1024)! });
    }
  }

  return {
    serverName: params.serverName,
    tools: tools.slice(0, 2_000),
    resources,
    resourceTemplates,
    prompts,
    capabilities: { resources: resourcesSupported, prompts: promptsSupported },
    errors,
  };
}

/** Cuts long strings anywhere in the raw result so the renderer never receives megabytes. */
function capStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > MCP_INSPECT_MAX_RESULT_TEXT_CHARS
      ? `${value.slice(0, MCP_INSPECT_MAX_RESULT_TEXT_CHARS)}… [cut: ${value.length} characters]`
      : value;
  }
  if (depth > 32) return "[too deep]";
  if (Array.isArray(value)) return value.map((item) => capStrings(item, depth + 1));
  if (value && typeof value === "object") {
    // JSON semantics: keys whose value is undefined are left out.
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, capStrings(item, depth + 1)]),
    );
  }
  return value;
}

export async function callMcpToolFromInspectorOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  logger?: Logger,
): Promise<OrvletMcpInspectCallToolResult> {
  const params = parseParams(orvletMcpInspectCallToolParamsSchema, rawParams);
  const mcpPort = await requireConnected(context, params.serverName);
  const descriptor = (await mcpPort.listTools()).find(
    (tool) => tool.serverName === params.serverName && tool.toolName === params.toolName,
  );
  if (!descriptor) throw new ProtocolRequestError(-32004, "This server does not offer that tool.");
  // A definition flagged as a possible prompt injection is not callable until the user exposes it.
  const admission = admitMcpToolDefinition(descriptor);
  if (!admission.admitted) {
    logger?.info("MCP inspector call refused: flagged definition", {
      event: "mcp.inspector.call",
      mcpServerName: params.serverName,
      mcpToolName: params.toolName,
      outcome: "definition_flagged",
    });
    return { outcome: "denied", message: mcpDefinitionRefusal(descriptor, admission.scan) };
  }
  const toolName = toMcpToolName(descriptor);
  const store = context.deps.sessionStore;
  if (!store) {
    return { outcome: "denied", message: "The project's permission rules could not be read, so the call was not run." };
  }
  let ruleset;
  try {
    ruleset = await store.getProjectPermission(projectIdFromDirectory(params.workspace.workspacePath));
  } catch {
    return { outcome: "denied", message: "The project's permission rules could not be read, so the call was not run." };
  }
  const decision = testToolCallAgainstPermissionRules(toolName, params.arguments, ruleset);
  const base = { event: "mcp.inspector.call", mcpServerName: params.serverName, mcpToolName: params.toolName };
  if (decision.behavior === "deny") {
    logger?.info("MCP inspector call refused by a rule", { ...base, outcome: "denied" });
    return { outcome: "denied", message: projectDenyReason(toolName, decision.rule) };
  }
  // Sending a message asks every time: no allow rule skips the confirmation (specs/apple-connectors.md).
  const alwaysAsk = isAppleDataAlwaysAskTool(
    { serverName: params.serverName, command: descriptor.serverCommand },
    params.toolName,
  );
  if ((decision.behavior !== "allow" || alwaysAsk) && !params.confirmed) {
    return { outcome: "confirm", title: `Use “${params.toolName}” from ${params.serverName}?` };
  }
  const startedAt = Date.now();
  try {
    const result = await mcpPort.callTool({
      serverName: params.serverName,
      toolName: params.toolName,
      arguments: params.arguments,
      workspacePath: params.workspace.workspacePath,
      ...(params.workspace.workspaceIdentity ? { workspaceIdentity: params.workspace.workspaceIdentity } : {}),
      ...(params.workspace.workspaceKey ? { workspaceKey: params.workspace.workspaceKey } : {}),
    });
    const durationMs = Date.now() - startedAt;
    logger?.info("MCP inspector call finished", { ...base, outcome: result.isError ? "tool_error" : "ok", durationMs });
    return { outcome: "done", result: capStrings({ ...result }) as Record<string, unknown>, durationMs };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    logger?.info("MCP inspector call failed", { ...base, outcome: "failed", durationMs });
    return {
      outcome: "done",
      result: { isError: true, error: clip(error instanceof Error ? error.message : String(error), 4096) },
      durationMs,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Apps page (specs/mcp-apps.md, "Apps page"): MCP Apps of connected servers outside a chat.
// ---------------------------------------------------------------------------------------------

function appVisibility(tool: { ui?: { visibility?: Array<"model" | "app"> } }): Array<"model" | "app"> {
  return tool.ui?.visibility && tool.ui.visibility.length > 0 ? tool.ui.visibility : ["model", "app"];
}

export async function listMcpAppsOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpListAppsResult> {
  parseParams(orvletMcpListAppsParamsSchema, rawParams);
  const mcpPort = context.deps.mcpPort;
  if (!mcpPort) return { apps: [], connectedServers: 0 };
  const statuses = await mcpPort.status();
  const connected = new Set(
    Object.entries(statuses)
      .filter(([, status]) => status?.status === "connected")
      .map(([name]) => name),
  );
  const candidates = (await mcpPort.listTools())
    .filter((tool) => connected.has(tool.serverName))
    .filter((tool) => {
      const uri = tool.ui?.resourceUri;
      return typeof uri === "string" && uri.startsWith("ui://") && uri.length <= 2048;
    });
  // One entry per server and resource: the tool that opens it (visible to the model) wins over
  // app-only tools, which the app calls from inside.
  const byResource = new Map<string, (typeof candidates)[number]>();
  for (const tool of candidates) {
    const key = `${tool.serverName}\u0000${tool.ui!.resourceUri!}`;
    const current = byResource.get(key);
    if (!current || (!appVisibility(current).includes("model") && appVisibility(tool).includes("model"))) {
      byResource.set(key, tool);
    }
  }
  const apps = [...byResource.values()].slice(0, MCP_APPS_PAGE_MAX_APPS).map((tool) => ({
    serverName: clip(tool.serverName, 256)!,
    toolName: clip(tool.toolName, 512)!,
    ...optional("description", clip(tool.description, 4096)),
    resourceUri: tool.ui!.resourceUri!,
    visibility: appVisibility(tool),
  }));
  return { apps, connectedServers: connected.size };
}

export async function readMcpAppPageResourceOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpAppReadResourceResult> {
  const params = parseParams(orvletMcpAppPageReadResourceParamsSchema, rawParams);
  const mcpPort = await requireConnected(context, params.serverName);
  if (!mcpPort.readResource) throw new ProtocolRequestError(-32601, "MCP Apps are not supported by this agent");
  const { contents } = await mcpPort.readResource({ serverName: params.serverName, uri: params.uri });
  return mcpAppResourceFromContents(params.uri, contents);
}

/** An app's tool call from the Apps page: same server, visible to apps, then the inspector's rules. */
export async function callMcpAppPageToolOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  logger?: Logger,
): Promise<OrvletMcpInspectCallToolResult> {
  const params = parseParams(orvletMcpAppPageCallToolParamsSchema, rawParams);
  const mcpPort = await requireConnected(context, params.serverName);
  const descriptor = (await mcpPort.listTools()).find(
    (tool) => tool.serverName === params.serverName && tool.toolName === params.toolName,
  );
  if (!descriptor) throw new ProtocolRequestError(-32004, "This server does not offer that tool.");
  if (!appVisibility(descriptor).includes("app")) {
    return { outcome: "denied", message: "This tool is not available to apps." };
  }
  return callMcpToolFromInspectorOp(context, params, logger);
}
