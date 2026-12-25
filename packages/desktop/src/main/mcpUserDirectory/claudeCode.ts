/**
 * Reuse of MCP servers configured for the terminal Claude Code (specs/mcp-claude-code-reuse.md).
 * Claude Code's files are only ever read. Turning a server on copies its config into the Orvlet user
 * MCP config through the normal save path (which enforces the install allowlist); off removes it.
 */

import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import type { ClaudeCodeMcpServerInfo, McpServerConfig } from "@orvlet/shared";
import { isRecord } from "./utils.js";
import { loadCliMcpFromUserDirectory, saveCliMcpToUserDirectory } from "./index.js";

export const claudeCodeMcpSetEnabledSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean(),
});

function homeDir(): string {
  const envHome = process.env.HOME?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

async function readServerMap(filePath: string): Promise<Record<string, McpServerConfig>> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf-8")) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return {};
    const out: Record<string, McpServerConfig> = {};
    for (const [name, config] of Object.entries(parsed.mcpServers)) {
      if (isRecord(config)) out[name] = config as McpServerConfig;
    }
    return out;
  } catch {
    // Missing, unreadable or malformed: nothing to offer.
    return {};
  }
}

/** Servers Claude Code has for every project; `~/.claude.json` wins over `~/.claude/settings.json`. */
export async function readClaudeCodeMcpServers(): Promise<Record<string, McpServerConfig>> {
  const home = homeDir();
  const fromSettings = await readServerMap(join(home, ".claude", "settings.json"));
  const fromState = await readServerMap(join(home, ".claude.json"));
  return { ...fromSettings, ...fromState };
}

function transportOf(config: McpServerConfig): ClaudeCodeMcpServerInfo["transport"] {
  const type = typeof config.type === "string" ? config.type.toLowerCase() : "";
  if (type === "sse") return "sse";
  if (type === "http" || type === "streamablehttp" || (!type && typeof config.url === "string")) return "http";
  return "stdio";
}

function summaryOf(config: McpServerConfig, transport: ClaudeCodeMcpServerInfo["transport"]): string {
  if (transport !== "stdio") {
    if (typeof config.url !== "string") return "";
    try {
      const url = new URL(config.url);
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return "";
    }
  }
  const command = typeof config.command === "string" ? config.command : "";
  const argCount = Array.isArray(config.args) ? config.args.length : 0;
  return argCount > 0 ? `${command} (${argCount} argument${argCount === 1 ? "" : "s"})` : command;
}

async function orvletUserServers(): Promise<Map<string, McpServerConfig>> {
  const { servers } = await loadCliMcpFromUserDirectory();
  return new Map(servers.filter((server) => server.scope === "user").map((server) => [server.name, server.config]));
}

export async function listClaudeCodeMcpServers(): Promise<ClaudeCodeMcpServerInfo[]> {
  const [found, mine] = await Promise.all([readClaudeCodeMcpServers(), orvletUserServers()]);
  return Object.entries(found)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, config]) => {
      const transport = transportOf(config);
      const copied = mine.get(name);
      return { name, transport, summary: summaryOf(config, transport), enabled: copied !== undefined && isDeepStrictEqual(copied, config) };
    });
}

export async function setClaudeCodeMcpServerEnabled(name: string, enabled: boolean): Promise<void> {
  const config = (await readClaudeCodeMcpServers())[name];
  if (!config) throw new Error(`Claude Code has no MCP server named "${name}".`);
  if (enabled) {
    await saveCliMcpToUserDirectory({ action: "upsert", source: "orvletagentmcp", name, config });
    return;
  }
  const existing = (await orvletUserServers()).get(name);
  // A same-named server the user wrote by hand is not ours to remove.
  if (existing && isDeepStrictEqual(existing, config)) {
    await saveCliMcpToUserDirectory({ action: "delete", source: "orvletagentmcp", name });
  }
}
