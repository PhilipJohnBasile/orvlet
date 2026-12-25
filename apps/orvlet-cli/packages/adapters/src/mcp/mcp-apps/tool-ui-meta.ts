import type { McpResourceContent, McpToolUiMeta } from "@orvlet/contracts";

/** MCP Apps extension id and the client capability Orvlet advertises (specs/mcp-apps.md). */
export function createMcpAppsClientExtensions(): Record<string, { mimeTypes: string[] }> {
  return { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } };
}

const MAX_RESOURCE_URI_LENGTH = 2048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads `_meta.ui` (and the legacy `_meta["ui/resourceUri"]`) from a listed tool. Only a `ui://` URI
 * is kept, and visibility only when it is a non-empty subset of "model"/"app".
 */
export function parseMcpToolUiMeta(tool: unknown): McpToolUiMeta | undefined {
  if (!isRecord(tool) || !isRecord(tool._meta)) return undefined;
  const meta = tool._meta;
  const ui = isRecord(meta.ui) ? meta.ui : {};
  const rawUri = typeof ui.resourceUri === "string" ? ui.resourceUri : meta["ui/resourceUri"];
  const resourceUri =
    typeof rawUri === "string" &&
    rawUri.startsWith("ui://") &&
    rawUri.length <= MAX_RESOURCE_URI_LENGTH
      ? rawUri
      : undefined;
  let visibility: Array<"model" | "app"> | undefined;
  if (Array.isArray(ui.visibility) && ui.visibility.length > 0) {
    const values = ui.visibility.filter(
      (value): value is "model" | "app" => value === "model" || value === "app",
    );
    if (values.length === ui.visibility.length) visibility = [...new Set(values)];
  }
  if (!resourceUri && !visibility) return undefined;
  return {
    ...(resourceUri ? { resourceUri } : {}),
    ...(visibility ? { visibility } : {}),
  };
}

const MAX_RESOURCE_CONTENTS = 8;

/** Keeps only well-formed text/blob resource items (bounded count). */
export function normalizeMcpResourceContents(contents: unknown): McpResourceContent[] {
  if (!Array.isArray(contents)) return [];
  const result: McpResourceContent[] = [];
  for (const item of contents.slice(0, MAX_RESOURCE_CONTENTS)) {
    if (!isRecord(item) || typeof item.uri !== "string") continue;
    result.push({
      uri: item.uri,
      ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType } : {}),
      ...(typeof item.text === "string" ? { text: item.text } : {}),
      ...(typeof item.blob === "string" ? { blob: item.blob } : {}),
      ...(isRecord(item._meta) ? { _meta: item._meta } : {}),
    });
  }
  return result;
}
