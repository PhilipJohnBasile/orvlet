/**
 * Types and limits of user-owned MCP connection presets (specs/mcp-presets.md). Data only.
 */
export const MCP_PRESET_FILE_MAX_BYTES = 1024 * 1024;
export const MCP_PRESET_FILE_MAX_ENTRIES = 100;
export const MCP_PRESET_FILE_VERSION = 1;
/**
 * The `secretInputs` entry of a removed OAuth client secret. The server form has no OAuth field, so
 * the draft note tells the user to add it in JSON mode (specs/mcp-presets.md).
 */
export const MCP_PRESET_OAUTH_CLIENT_SECRET_INPUT = "OAuth client secret";

export interface McpPresetServer {
  type: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Non-secret authorization-code settings only; consent is never part of a preset. */
  oauth?: { clientId?: string; clientName?: string; scope?: string; redirectPath?: string };
}

/** Declared by the file itself; shown as not verified. */
export interface McpPresetDeclaredSource {
  name?: string;
  url?: string;
}

export interface McpPresetOrigin {
  kind: "file";
  /** The file's name, without its folder. */
  fileName: string;
  /** SHA-256 (hex) of the imported file bytes. */
  sha256: string;
  /** The entry's name in the file. */
  entryName: string;
  importedAt: string;
  declaredSource?: McpPresetDeclaredSource;
}

export interface McpPreset {
  id: string;
  /** Suggested MCP server name. */
  name: string;
  title?: string;
  description?: string;
  server: McpPresetServer;
  /** Values left out on import because they looked secret; entered by the user when used. */
  secretInputs: string[];
  origin: McpPresetOrigin;
  savedAt: string;
}

/** One valid entry of a preset file, as reviewed before saving. */
export interface McpPresetCandidate {
  /** The entry's name in the file; unique within the file. */
  key: string;
  name: string;
  title?: string;
  description?: string;
  server: McpPresetServer;
  secretInputs: string[];
  warnings: string[];
  /** The saved preset this entry would replace (same file content and entry). */
  savedPresetId?: string;
}

export interface McpPresetRejectedEntry {
  key: string;
  reason: string;
}

export interface McpPresetFileInspection {
  inspectionId: string;
  fileName: string;
  sha256: string;
  format: "orvlet" | "mcpServers";
  declaredSource?: McpPresetDeclaredSource;
  candidates: McpPresetCandidate[];
  rejected: McpPresetRejectedEntry[];
  expiresAt: string;
}

export interface McpPresetSaveRequest {
  inspectionId: string;
  /** Entry keys the user selected. */
  keys: string[];
}

export interface McpPresetSaveResult {
  saved: McpPreset[];
}

export interface McpPresetListResult {
  presets: McpPreset[];
}

export interface ParsedMcpPresetFile {
  format: McpPresetFileInspection["format"];
  declaredSource?: McpPresetDeclaredSource;
  candidates: Array<Omit<McpPresetCandidate, "savedPresetId">>;
  rejected: McpPresetRejectedEntry[];
}
