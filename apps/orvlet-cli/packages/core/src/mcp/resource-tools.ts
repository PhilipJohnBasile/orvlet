// MCP resource tools (specs/mcp-resources.md): ListMcpResources and ReadMcpResource. Registered
// only when a connected server of the task offers resources; they use the `mcp` permission, so
// the MCP approval rules apply.

import {
  READ_IMAGE_MAX_BASE64_BYTES,
  type JsonSchema,
  type McpPort,
  type McpResourceContent,
  type McpResourceListing,
  type ModelMessageContent,
  type ModelMessageContentBlock,
} from "@orvlet/contracts";
import type { ToolRegistry } from "../tool/registry.js";
import type { ToolEntry } from "../tool/types.js";
import { createToolRuleNameSet } from "../tool/tool-visibility.js";
import { resolveProfileMcpServerScope, scopeMcpResourcePort } from "./profile-server-scope.js";

export const LIST_MCP_RESOURCES_TOOL_NAME = "ListMcpResources";
export const READ_MCP_RESOURCE_TOOL_NAME = "ReadMcpResource";
export const MCP_RESOURCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  LIST_MCP_RESOURCES_TOOL_NAME,
  READ_MCP_RESOURCE_TOOL_NAME,
]);

export const MCP_RESOURCES_LISTED_PER_SERVER = 200;
export const MCP_TEMPLATES_LISTED_PER_SERVER = 100;
export const MCP_RESOURCE_TEXT_MAX_CHARS = 100_000;
const MCP_RESOURCE_TIMEOUT_MS = 30_000;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const listInputSchema = {
  type: "object",
  properties: {
    server: {
      type: "string",
      description: "Name of one MCP server. Omit to list the resources of every connected server.",
    },
  },
  additionalProperties: false,
} satisfies JsonSchema;

const readInputSchema = {
  type: "object",
  properties: {
    server: { type: "string", description: "Name of the MCP server that provides the resource." },
    uri: { type: "string", description: "URI of the resource, as listed (or filled in from a template)." },
  },
  required: ["server", "uri"],
  additionalProperties: false,
} satisfies JsonSchema;

const outputSchema = { type: "object", additionalProperties: true } satisfies JsonSchema;

interface ListOutput {
  text: string;
}

export interface ReadMcpResourceOutput {
  server: string;
  uri: string;
  contents: McpResourceContent[];
}

function stringInput(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function formatMcpResourceListing(listing: McpResourceListing, servers: readonly string[]): string {
  const names = [...new Set([...servers, ...listing.errors.map((error) => error.serverName)])];
  if (names.length === 0) return "No connected MCP server offers resources.";
  const sections: string[] = [];
  for (const serverName of names) {
    const lines = [`Server ${serverName}:`];
    const error = listing.errors.find((entry) => entry.serverName === serverName);
    if (error) {
      lines.push(`  Could not list resources: ${error.error}`);
      sections.push(lines.join("\n"));
      continue;
    }
    const resources = listing.resources.filter((entry) => entry.serverName === serverName);
    const templates = listing.templates.filter((entry) => entry.serverName === serverName);
    if (resources.length === 0 && templates.length === 0) lines.push("  No resources.");
    for (const resource of resources.slice(0, MCP_RESOURCES_LISTED_PER_SERVER)) {
      const details = [resource.title ?? resource.name, resource.mimeType, resource.description]
        .filter((part): part is string => Boolean(part))
        .map((part) => part.replace(/\s+/gu, " ").slice(0, 300));
      lines.push(`  - ${resource.uri}${details.length > 0 ? ` — ${details.join(" · ")}` : ""}`);
    }
    if (resources.length > MCP_RESOURCES_LISTED_PER_SERVER) {
      lines.push(`  (${resources.length - MCP_RESOURCES_LISTED_PER_SERVER} more resources not shown)`);
    }
    if (templates.length > 0) lines.push("  Templates (fill in the {placeholders} and read the URI):");
    for (const template of templates.slice(0, MCP_TEMPLATES_LISTED_PER_SERVER)) {
      const details = [template.title ?? template.name, template.mimeType, template.description]
        .filter((part): part is string => Boolean(part))
        .map((part) => part.replace(/\s+/gu, " ").slice(0, 300));
      lines.push(`  - ${template.uriTemplate}${details.length > 0 ? ` — ${details.join(" · ")}` : ""}`);
    }
    if (templates.length > MCP_TEMPLATES_LISTED_PER_SERVER) {
      lines.push(`  (${templates.length - MCP_TEMPLATES_LISTED_PER_SERVER} more templates not shown)`);
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

function base64Bytes(value: string): number {
  return Math.floor((value.replace(/=+$/u, "").length * 3) / 4);
}

export function formatMcpResourceContents(output: ReadMcpResourceOutput): ModelMessageContent {
  if (output.contents.length === 0) return `The resource ${output.uri} on ${output.server} is empty.`;
  const blocks: ModelMessageContentBlock[] = [];
  let remaining = MCP_RESOURCE_TEXT_MAX_CHARS;
  for (const item of output.contents) {
    const header = `Resource ${item.uri}${item.mimeType ? ` (${item.mimeType})` : ""} from ${output.server}:`;
    if (typeof item.text === "string") {
      const text = item.text.length > remaining ? `${item.text.slice(0, Math.max(0, remaining))}\n[truncated]` : item.text;
      remaining = Math.max(0, remaining - item.text.length);
      blocks.push({ type: "text", text: `${header}\n${text}` });
      continue;
    }
    if (typeof item.blob === "string") {
      const mimeType = item.mimeType?.toLowerCase() ?? "";
      if (IMAGE_MIME_TYPES.has(mimeType) && item.blob.length <= READ_IMAGE_MAX_BASE64_BYTES) {
        blocks.push({ type: "text", text: header });
        blocks.push({
          type: "image",
          mediaType: mimeType,
          dataUrl: `data:${mimeType};base64,${item.blob}`,
          source: {
            id: "mcp-resource-image",
            kind: "inline",
            mimeType,
            placeholder: "MCP resource image",
            sizeBytes: base64Bytes(item.blob),
          },
        });
        continue;
      }
      blocks.push({
        type: "text",
        text: `${header}\n[Binary content, ${base64Bytes(item.blob)} bytes, not shown]`,
      });
      continue;
    }
    blocks.push({ type: "text", text: `${header}\n[No content]` });
  }
  if (blocks.every((block) => block.type === "text")) {
    return blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n\n");
  }
  return blocks;
}

function resourcePermission(reason: string): ToolEntry["permission"] {
  return {
    permission: "mcp",
    reason,
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: true,
    patternSources: ["toolName", "input"],
    denyPriority: "beforeAsk",
  };
}

function commonEntry(name: string, description: string) {
  return {
    outputSchema,
    metadata: {
      concurrentSafe: true,
      destructive: false,
      description,
      name,
      needsApproval: true,
      readOnly: true,
      riskLevel: "low" as const,
      sideEffectScope: "network" as const,
      timeoutMs: MCP_RESOURCE_TIMEOUT_MS,
      untrustedContent: "outside" as const,
    },
    resultBudget: {
      maxInlineBytes: 200_000,
      maxModelBytes: 150_000,
      strategy: "truncate" as const,
      preview: { direction: "head" as const },
    },
    timeout: { defaultMs: MCP_RESOURCE_TIMEOUT_MS, allowCallOverride: false },
    cancellation: {
      supported: true,
      cleanup: "bestEffort" as const,
      userVisibleMessage: `${name} was cancelled`,
    },
    trace: {
      required: true as const,
      propagateToAdapters: true,
      recordInput: "summary" as const,
      recordOutput: "summary" as const,
    },
  };
}

export function createMcpResourceToolEntries(mcpPort: McpPort): ToolEntry[] {
  const listEntry: ToolEntry = {
    ...commonEntry(
      LIST_MCP_RESOURCES_TOOL_NAME,
      "Lists the resources and resource templates that connected MCP servers provide (files, records, documents), with their URIs. Read one with ReadMcpResource.",
    ),
    capability: "List resources of connected MCP servers",
    inputSchema: listInputSchema,
    permission: resourcePermission("Lists resources of connected MCP servers"),
    handler: async (input, context): Promise<ListOutput> => {
      if (!mcpPort.listResources || !mcpPort.listResourceServers) {
        throw new Error("MCP resources are not supported in this task");
      }
      const server = stringInput(input, "server");
      const servers = server ? [server] : await mcpPort.listResourceServers();
      const listing = await mcpPort.listResources(server ? { serverName: server } : {}, {
        signal: context.abortSignal,
        timeoutMs: MCP_RESOURCE_TIMEOUT_MS,
      });
      return { text: formatMcpResourceListing(listing, servers) };
    },
    formatModelContent: (output) =>
      typeof (output as ListOutput | undefined)?.text === "string"
        ? (output as ListOutput).text
        : JSON.stringify(output),
  };
  const readEntry: ToolEntry = {
    ...commonEntry(
      READ_MCP_RESOURCE_TOOL_NAME,
      "Reads one resource from a connected MCP server by its URI (from ListMcpResources, or a template with its placeholders filled in).",
    ),
    capability: "Read one resource of a connected MCP server",
    inputSchema: readInputSchema,
    permission: resourcePermission("Reads a resource of a connected MCP server"),
    // specs/privacy-filter.md "Tool egress": the URI goes to the server; a remote one is off this Mac.
    resolvePrivacyEgress: async (input) => {
      const server = stringInput(input, "server");
      const statuses: Record<string, { transport?: string }> = await mcpPort.status().catch(() => ({}));
      const transport = server ? statuses[server]?.transport : undefined;
      return transport === "stdio" ? undefined : `the MCP server ${server ?? "(unknown)"}`;
    },
    handler: async (input, context): Promise<ReadMcpResourceOutput> => {
      const server = stringInput(input, "server");
      const uri = stringInput(input, "uri");
      if (!server || !uri) throw new Error("ReadMcpResource needs a server and a uri");
      if (!mcpPort.readResource) throw new Error("MCP resources are not supported in this task");
      const connected = (await mcpPort.status())[server]?.status === "connected";
      if (!connected) throw new Error(`MCP server ${server} is not connected in this task`);
      const { contents } = await mcpPort.readResource(
        { serverName: server, uri },
        { signal: context.abortSignal, timeoutMs: MCP_RESOURCE_TIMEOUT_MS },
      );
      return { server, uri, contents };
    },
    formatModelContent: (output) => formatMcpResourceContents(output as ReadMcpResourceOutput),
  };
  return [listEntry, readEntry];
}

/**
 * Registers the resource tools when a connected server offers resources. Returns the registered
 * names (none when no server offers resources or the tool rules exclude them).
 */
export async function registerMcpResourceTools(
  registry: ToolRegistry,
  mcpPort: McpPort,
  options: {
    allowedTools?: readonly string[];
    disallowedTools?: readonly string[];
    /** Discovery may finish after the owning session or server configuration changed. */
    isCurrent?: () => boolean;
    /** A main-agent profile's MCP servers (specs/agent-profiles.md): other servers are not reached. */
    allowedServers?: readonly string[];
    /** Servers the Host supplied as built-in (`mcp.builtInServerNames`). */
    builtInServers?: readonly string[];
  } = {},
): Promise<string[]> {
  mcpPort = scopeMcpResourcePort(
    mcpPort,
    resolveProfileMcpServerScope(options.allowedServers, options.builtInServers),
  );
  if (!mcpPort.listResourceServers || !mcpPort.readResource) return [];
  const servers = await mcpPort.listResourceServers().catch(() => [] as string[]);
  if (servers.length === 0 || options.isCurrent?.() === false) return [];
  const allowed = options.allowedTools ? new Set(options.allowedTools) : undefined;
  const disallowed = createToolRuleNameSet(options.disallowedTools);
  const registered: string[] = [];
  for (const entry of createMcpResourceToolEntries(mcpPort)) {
    const name = entry.metadata.name;
    if (allowed && !allowed.has(name)) continue;
    if (disallowed?.has(name)) continue;
    if (registry.get(name)) continue;
    registry.register(entry);
    registered.push(name);
  }
  return registered;
}
