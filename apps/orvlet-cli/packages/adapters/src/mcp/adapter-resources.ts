import type {
  McpCallToolOptions,
  McpCompleteRequest,
  McpCompleteResult,
  McpGetPromptRequest,
  McpGetSkillRequest,
  McpGetSkillResult,
  McpListResourcesRequest,
  McpListSkillsRequest,
  McpPromptListing,
  McpPromptResult,
  McpReadResourceRequest,
  McpReadSkillDirectoryRequest,
  McpReadSkillFileRequest,
  McpResourceContent,
  McpResourceListing,
  McpSkillDirectoryListing,
  McpSkillFile,
  McpSkillListing,
} from "@orvlet/contracts";
import { normalizeMcpResourceContents } from "./mcp-apps/tool-ui-meta.js";
import { withTimeout } from "./timeout.js";
import { DEFAULT_MCP_TIMEOUT_MS, MCP_PING_TIMEOUT_MS } from "./adapter-policy.js";
import {
  getMcpSkill,
  listConnectedSkillServers,
  listMcpSkills,
  readMcpSkillDirectory,
  readMcpSkillFile,
} from "./adapter-skills.js";
import { isPeerAnsweredError, normalizeResourceDescriptors, normalizeResourceTemplateDescriptors } from "./adapter-values.js";
import { McpAdapterTools } from "./adapter-tools.js";

export abstract class McpAdapterResources extends McpAdapterTools {
  override async pingServer(name: string, options: { timeoutMs?: number } = {}): Promise<boolean> {
    const record = this.records.get(name);
    // A deferred server has no process to ask; answering false would make the pool start it.
    if (record?.deferred && !record.client) return true;
    if (!record?.client || record.status.status !== "connected") {
      return false;
    }
    const timeoutMs = Math.min(
      options.timeoutMs ?? MCP_PING_TIMEOUT_MS,
      record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
    );
    const generation = this.connectionGenerations.get(name) ?? 0;
    try {
      await record.client.ping({ timeout: timeoutMs });
      return true;
    } catch (error) {
      // A JSON-RPC error response from the server (for example, a failed ping) means the connection itself is alive and does not indicate a disconnect.
      if (isPeerAnsweredError(error)) {
        return true;
      }
      if (!this.isCurrentConnection(name, generation)) return false;
      const current = this.records.get(name);
      if (current && current.client === record.client) {
        current.status = this.createStatus(current.config, "disconnected", {
          error: "MCP server did not answer ping",
          failureKind: "unexpected_disconnect",
        });
      }
      this.logger?.warn("MCP server ping failed", {
        ...this.connectionContext,
        error: error instanceof Error ? error.message : String(error),
        event: "mcp.server.ping.failed",
        mcpServerName: name,
        status: "failed",
        transport: record.config.type,
      });
      return false;
    }
  }

  override async listResources(
    request: McpListResourcesRequest = {},
    options: McpCallToolOptions = {},
  ): Promise<McpResourceListing> {
    const listing: McpResourceListing = { resources: [], templates: [], errors: [] };
    const names = request.serverName ? [request.serverName] : await this.listResourceServers();
    for (const serverName of names) {
      const record = this.records.get(serverName);
      if (!record?.client || record.status.status !== "connected") {
        listing.errors.push({ serverName, error: "The server is not connected" });
        continue;
      }
      if (record.resources !== true) {
        listing.errors.push({ serverName, error: "The server does not offer resources" });
        continue;
      }
      const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
      try {
        const [resources, templates] = await Promise.all([
          withTimeout(
            record.client.listResources(),
            timeoutMs,
            `MCP resource listing of ${serverName} timed out after ${timeoutMs}ms`,
            options.signal,
          ),
          withTimeout(
            record.client.listResourceTemplates(),
            timeoutMs,
            `MCP resource template listing of ${serverName} timed out after ${timeoutMs}ms`,
            options.signal,
          ).catch(() => ({ resourceTemplates: [] })),
        ]);
        listing.resources.push(...normalizeResourceDescriptors(serverName, resources.resources));
        listing.templates.push(
          ...normalizeResourceTemplateDescriptors(serverName, templates.resourceTemplates),
        );
      } catch (error) {
        listing.errors.push({ serverName, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return listing;
  }

  /** `prompts/list` on a connected server, for the MCP tool inspector (specs/mcp-server-mode.md). */
  override async listPrompts(
    request: { serverName: string },
    options: McpCallToolOptions = {},
  ): Promise<McpPromptListing> {
    const record = this.records.get(request.serverName);
    if (!record?.client || record.status.status !== "connected") {
      throw new Error(`MCP server is not connected: ${request.serverName}`);
    }
    if (!record.client.getServerCapabilities()?.prompts) return { supported: false, prompts: [] };
    const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const listed = await withTimeout(
      record.client.listPrompts(),
      timeoutMs,
      `MCP prompt listing of ${request.serverName} timed out after ${timeoutMs}ms`,
      options.signal,
    );
    return {
      supported: true,
      prompts: listed.prompts.map((prompt) => ({
        serverName: request.serverName,
        name: prompt.name,
        ...(typeof prompt.title === "string" ? { title: prompt.title } : {}),
        ...(typeof prompt.description === "string" ? { description: prompt.description } : {}),
        ...(Array.isArray(prompt.arguments)
          ? {
              arguments: prompt.arguments.map((argument) => ({
                name: argument.name,
                ...(typeof argument.description === "string" ? { description: argument.description } : {}),
                ...(typeof argument.required === "boolean" ? { required: argument.required } : {}),
              })),
            }
          : {}),
      })),
    };
  }

  /** `prompts/get` on a connected server (specs/mcp-resources.md). */
  override async getPrompt(
    request: McpGetPromptRequest,
    options: McpCallToolOptions = {},
  ): Promise<McpPromptResult> {
    const record = this.records.get(request.serverName);
    if (!record?.client || record.status.status !== "connected") {
      throw new Error(`MCP server is not connected: ${request.serverName}`);
    }
    if (!record.client.getServerCapabilities()?.prompts) {
      throw new Error(`MCP server does not offer prompts: ${request.serverName}`);
    }
    const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const result = await withTimeout(
      record.client.getPrompt({
        name: request.name,
        ...(request.arguments ? { arguments: request.arguments } : {}),
      }),
      timeoutMs,
      `MCP prompt ${request.serverName}/${request.name} timed out after ${timeoutMs}ms`,
      options.signal,
    );
    return {
      ...(typeof result.description === "string" ? { description: result.description } : {}),
      messages: result.messages.map((message) => ({
        role: message.role,
        content: message.content as Record<string, unknown>,
      })),
    };
  }

  /** `completion/complete` on a connected server (specs/mcp-resources.md). */
  override async complete(
    request: McpCompleteRequest,
    options: McpCallToolOptions = {},
  ): Promise<McpCompleteResult> {
    const record = this.records.get(request.serverName);
    if (!record?.client || record.status.status !== "connected") {
      throw new Error(`MCP server is not connected: ${request.serverName}`);
    }
    if (!record.client.getServerCapabilities()?.completions) {
      return { supported: false, values: [] };
    }
    const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const result = await withTimeout(
      record.client.complete({
        ref: request.ref,
        argument: request.argument,
        ...(request.context ? { context: request.context } : {}),
      }),
      timeoutMs,
      `MCP completion on ${request.serverName} timed out after ${timeoutMs}ms`,
      options.signal,
    );
    return {
      supported: true,
      values: result.completion.values,
      ...(typeof result.completion.total === "number" ? { total: result.completion.total } : {}),
      ...(typeof result.completion.hasMore === "boolean"
        ? { hasMore: result.completion.hasMore }
        : {}),
    };
  }

  override async listSkillServers(): Promise<string[]> {
    return listConnectedSkillServers(this.records);
  }

  override async listSkills(
    request: McpListSkillsRequest = {},
    options: McpCallToolOptions = {},
  ): Promise<McpSkillListing> {
    return await listMcpSkills(this.records, request, options);
  }

  override async getSkill(
    request: McpGetSkillRequest,
    options: McpCallToolOptions = {},
  ): Promise<McpGetSkillResult> {
    return await getMcpSkill(this.records, request, options);
  }

  override async readSkillFile(
    request: McpReadSkillFileRequest,
    options: McpCallToolOptions = {},
  ): Promise<McpSkillFile> {
    return await readMcpSkillFile(this.records, request, options);
  }

  override async readSkillDirectory(
    request: McpReadSkillDirectoryRequest,
    options: McpCallToolOptions = {},
  ): Promise<McpSkillDirectoryListing> {
    return await readMcpSkillDirectory(this.records, request, options);
  }

  /** `resources/read` on a connected server (specs/mcp-apps.md, specs/mcp-resources.md). */
  override async readResource(
    request: McpReadResourceRequest,
    options: McpCallToolOptions = {},
  ): Promise<{ contents: McpResourceContent[] }> {
    const record = this.records.get(request.serverName);
    if (!record?.client || record.status.status !== "connected") {
      throw new Error(`MCP server is not connected: ${request.serverName}`);
    }
    const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const result = await withTimeout(
      record.client.readResource({ uri: request.uri }),
      timeoutMs,
      `MCP resource ${request.serverName}/${request.uri} timed out after ${timeoutMs}ms`,
      options.signal,
    );
    return { contents: normalizeMcpResourceContents(result.contents) };
  }


}
