/**
 * Cursor local runtime agent contract (row 3109; specs/cursor-local-agent-row3109.md).
 * Pure data, schemas and helpers shared by the Host service, runtime adapter and Settings UI.
 * No Node imports, no I/O, no secret values.
 */
import { z } from "zod";

export const CURSOR_AGENT_ID = "cursor";
export const CURSOR_LOCAL_PROTOCOL = "cursor-local";

/**
 * Host-private OS-backed credential namespace for a user-supplied Cursor API key.
 * Blocked from general renderer credential RPC in createRendererCredentialService.
 */
export const CURSOR_API_KEY_CREDENTIAL_PREFIX = "cursor-agent:";
export const CURSOR_API_KEY_CREDENTIAL_KEY = "cursor-agent:api-key";

export const CURSOR_CONFIG_MAX_FILE_BYTES = 512 * 1024;
export const CURSOR_CONFIG_MAX_MCP_SERVERS = 128;
export const CURSOR_CONFIG_MAX_PLUGINS = 128;
export const CURSOR_CONFIG_MAX_DIAGNOSTICS = 64;

export const CURSOR_READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"] as const);
export const CURSOR_READ_ONLY_MODES = new Set(["ask", "plan", "read-only", "readonly"] as const);

export const cursorLocalAuthModeSchema = z.enum(["stored-api-key", "cursor-cli"]);
export type CursorLocalAuthMode = z.infer<typeof cursorLocalAuthModeSchema>;

/** Write-only auth presence status for Settings; never carries or reveals a key value. */
export const cursorLocalStatusSchema = z.object({
  hasStoredApiKey: z.boolean(),
  authMode: cursorLocalAuthModeSchema,
});
export type CursorLocalStatus = z.infer<typeof cursorLocalStatusSchema>;

export const cursorMcpServerSummarySchema = z.object({
  name: z.string().min(1).max(256),
  scope: z.enum(["user", "project"]),
  sourcePath: z.string().min(1).max(1024),
  transport: z.enum(["stdio", "http", "sse", "unknown"]),
  /** Sanitized executable label (stdio) or sanitized origin+path (http/sse). Never holds secrets. */
  command: z.string().max(512).optional(),
  url: z.string().max(1024).optional(),
  /** Environment variable names only; values are never returned or logged. */
  envKeys: z.array(z.string().max(128)).max(128),
  /** HTTP header names only; values are never returned or logged. */
  headerKeys: z.array(z.string().max(128)).max(128),
  /** True when the on-disk entry carried env/header/URL/arg values that were withheld. */
  hasRedactedSecrets: z.boolean(),
  status: z.enum(["configured", "disabled", "invalid"]),
  note: z.string().max(500).optional(),
});
export type CursorMcpServerSummary = z.infer<typeof cursorMcpServerSummarySchema>;

export const cursorPluginSummarySchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  version: z.string().max(100).optional(),
  description: z.string().max(500).optional(),
  scope: z.enum(["user", "project"]),
  sourcePath: z.string().min(1).max(1024),
  status: z.enum(["configured", "invalid"]),
  mcpServerNames: z.array(z.string().max(256)).max(128),
  note: z.string().max(500).optional(),
});
export type CursorPluginSummary = z.infer<typeof cursorPluginSummarySchema>;

export const cursorDiskConfigSummarySchema = z.object({
  mcpServers: z.array(cursorMcpServerSummarySchema).max(CURSOR_CONFIG_MAX_MCP_SERVERS),
  plugins: z.array(cursorPluginSummarySchema).max(CURSOR_CONFIG_MAX_PLUGINS),
  diagnostics: z.array(z.string().max(500)).max(CURSOR_CONFIG_MAX_DIAGNOSTICS),
  inspectedAt: z.string().max(64),
});
export type CursorDiskConfigSummary = z.infer<typeof cursorDiskConfigSummarySchema>;

export interface ParsedCursorModelSpec {
  readonly baseModel: string;
  readonly parameters: Readonly<Record<string, string>>;
}

const PARAM_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/u;
const PARAM_VALUE_PATTERN = /^[a-zA-Z0-9._:/-]{1,64}$/u;

/**
 * Parses Cursor's parameterized model syntax, e.g.
 * `claude-opus-4-8[context=1m,effort=high,fast=false]`.
 * Unknown or malformed bracket syntax leaves the full string as `baseModel` with empty params.
 */
export function parseCursorParameterizedModel(raw: string): ParsedCursorModelSpec {
  const trimmed = raw.trim();
  const open = trimmed.indexOf("[");
  if (open <= 0 || !trimmed.endsWith("]")) {
    return { baseModel: trimmed, parameters: {} };
  }
  const baseModel = trimmed.slice(0, open).trim();
  const inside = trimmed.slice(open + 1, -1).trim();
  if (!baseModel || !inside) {
    return { baseModel: trimmed, parameters: {} };
  }
  const parameters: Record<string, string> = {};
  for (const segment of inside.split(",")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) return { baseModel: trimmed, parameters: {} };
    const key = segment.slice(0, eq).trim().toLowerCase();
    const value = segment.slice(eq + 1).trim();
    if (!PARAM_KEY_PATTERN.test(key) || !PARAM_VALUE_PATTERN.test(value)) {
      return { baseModel: trimmed, parameters: {} };
    }
    parameters[key] = value;
  }
  return { baseModel, parameters };
}

/**
 * Formats a base model and validated parameter overrides into Cursor's bracket syntax
 * (`base[context=1m,effort=high]`), sorted by key for deterministic wire values.
 */
export function formatCursorParameterizedModel(
  baseModel: string,
  parameters: Readonly<Record<string, string | undefined>>,
): string {
  const base = parseCursorParameterizedModel(baseModel).baseModel;
  const entries = Object.entries(parameters)
    .filter((entry): entry is [string, string] => {
      const [key, value] = entry;
      return (
        typeof value === "string" &&
        PARAM_KEY_PATTERN.test(key.trim()) &&
        PARAM_VALUE_PATTERN.test(value.trim())
      );
    })
    .map(([key, value]) => [key.trim().toLowerCase(), value.trim()] as const)
    .toSorted(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return base;
  return `${base}[${entries.map(([key, value]) => `${key}=${value}`).join(",")}]`;
}

/**
 * Strips credentials, query strings and fragments from a Cursor MCP URL so secrets in URLs never
 * reach logs or Settings UI.
 */
export function sanitizeCursorMcpUrl(rawUrl: string): {
  url?: string;
  hadSecrets: boolean;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { hadSecrets: false };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { hadSecrets: false };
    }
    const hadSecrets = Boolean(parsed.username || parsed.password || parsed.search || parsed.hash);
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    return {
      url: `${parsed.origin}${pathname}`.slice(0, 1024),
      hadSecrets,
    };
  } catch {
    return { hadSecrets: true };
  }
}

/** Returns true only for strictly read-only tool kinds. */
export function isCursorReadOnlyToolKind(kind: string | undefined): boolean {
  if (!kind) return false;
  return CURSOR_READ_ONLY_TOOL_KINDS.has(
    kind.trim().toLowerCase() as "read" | "search" | "think" | "fetch",
  );
}

/** Returns true when a Cursor mode identifier represents a read-only mode (`ask` or `plan`). */
export function isCursorReadOnlyMode(mode: string | undefined): boolean {
  if (!mode) return false;
  return CURSOR_READ_ONLY_MODES.has(
    mode.trim().toLowerCase() as "ask" | "plan" | "read-only" | "readonly",
  );
}
