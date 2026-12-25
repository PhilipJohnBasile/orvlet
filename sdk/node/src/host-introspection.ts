// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Introspection and isolation for SDK hosts (ledger rows 1910 and 1902, specs/sdk-host-control.md).
import { OrvletAcpError } from "./acp-error.js";

export type ContextRowId =
  | "messages"
  | "system_prompt"
  | "system_tools"
  | "mcp_tools"
  | "skills"
  | "memory_files"
  | "autocompact_buffer"
  | "free";

export interface ContextUsageRow {
  /** A stable id; labels may change, ids do not. */
  id: ContextRowId;
  label: string;
  tokens: number;
  /** Share of the context window, 0 to 1. */
  percentOfWindow: number;
}

export interface ContextDetailItem {
  name: string;
  tokens: number;
  serverName?: string;
  path?: string;
}

export interface ContextUsageReport {
  mode: "summary" | "full";
  /** False before the first model request of the session. */
  measured: boolean;
  usedTokens: number;
  windowTokens: number;
  usedPercent: number;
  autoCompactThresholdTokens: number | null;
  tokensUntilAutoCompact: number | null;
  rows: ContextUsageRow[];
  /** `full` mode only: the items behind the MCP, deferred-tool and memory rows. */
  detail?: { mcpTools: ContextDetailItem[]; deferredTools: ContextDetailItem[]; memoryFiles: ContextDetailItem[] };
}

export interface EffectiveSettings {
  cwd: string;
  /** Settings that are set, with the layers they come from; secrets are redacted by the agent. */
  settings: Array<{ key: string; value: string; redacted: boolean; layers: string[] }>;
  files: Array<{ path: string; layer: "user" | "project"; status: string }>;
  diagnostics: Array<{ code: string; summary: string; path?: string }>;
  truncated: boolean;
}

export interface SessionCapabilities {
  models: Array<{ provider: string; model: string; label: string; contextWindow?: number; current: boolean; disabledReason?: string }>;
  currentModel?: string;
  plugins: Array<{ id: string; name: string; enabled: boolean }>;
  /** Plugins that failed to load. */
  pluginLoadErrors: Array<{ code: string; message: string; pluginId?: string; path?: string }>;
  commands: Array<{ name: string; description: string; source: "builtin" | "custom" }>;
  subagents: Array<{ name: string; description: string; source: string }>;
}

/** What `isolation` of `newSession` asks for (ledger row 1902); it only removes capability. */
export interface OrvletIsolation {
  /** Setting layers that load; an empty list loads none. Omit to keep today's behavior. */
  settingSources?: ReadonlyArray<"user" | "project">;
  /** The exact built-in tool names the session offers (MCP and extension tools only if named); `[]` offers none. */
  tools?: readonly string[];
  /** Skills of the main session: `"none"` or a list of names. */
  skills?: "none" | readonly string[];
  /** `"only-passed"`: only the MCP servers given to `newSession` (and Orvlet's own built-ins). */
  mcp?: "only-passed";
}

export interface EffectiveConfiguration {
  isolated: boolean;
  settingSources: Array<"user" | "project">;
  tools: string[];
  skills: string[];
  mcpServers: Array<{ name: string; status: string }>;
  mcpOnlyPassed: boolean;
  subagents: Array<{ name: string; skills: "inherit" | "none" | string[]; skipInstructions: boolean }>;
}

export function isolationMeta(isolation: OrvletIsolation | undefined): Record<string, unknown> {
  if (!isolation) return {};
  for (const source of isolation.settingSources ?? []) {
    if (source !== "user" && source !== "project")
      throw new OrvletAcpError(-32602, `The setting source "${String(source)}" is not user or project.`);
  }
  if (isolation.mcp !== undefined && isolation.mcp !== "only-passed")
    throw new OrvletAcpError(-32602, 'isolation.mcp must be "only-passed".');
  return {
    isolation: {
      ...(isolation.settingSources !== undefined ? { settingSources: [...isolation.settingSources] } : {}),
      ...(isolation.tools !== undefined ? { tools: [...isolation.tools] } : {}),
      ...(isolation.skills !== undefined ? { skills: isolation.skills === "none" ? "none" : [...isolation.skills] } : {}),
      ...(isolation.mcp !== undefined ? { mcp: isolation.mcp } : {}),
    },
  };
}
