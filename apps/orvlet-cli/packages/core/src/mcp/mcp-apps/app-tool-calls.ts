import type { McpToolDescriptor } from "@orvlet/contracts";

/**
 * MCP Apps tool visibility (specs/mcp-apps.md). Tool call ids that an app bridge request started are
 * recorded here by the protocol operation before the call enters the normal executor, so an app-only
 * tool can refuse any call that the model produced.
 */
const appInitiatedToolCallIds = new Set<string>();
const MAX_TRACKED_CALLS = 256;

export function markMcpAppToolCall(toolCallId: string): () => void {
  if (appInitiatedToolCallIds.size >= MAX_TRACKED_CALLS) {
    const oldest = appInitiatedToolCallIds.values().next().value;
    if (oldest !== undefined) appInitiatedToolCallIds.delete(oldest);
  }
  appInitiatedToolCallIds.add(toolCallId);
  return () => {
    appInitiatedToolCallIds.delete(toolCallId);
  };
}

export function isMcpAppToolCall(toolCallId: string | undefined): boolean {
  return toolCallId !== undefined && appInitiatedToolCallIds.has(toolCallId);
}

/** Default visibility is ["model", "app"]. */
export function isMcpToolVisibleToModel(descriptor: Pick<McpToolDescriptor, "ui">): boolean {
  return descriptor.ui?.visibility?.includes("model") ?? true;
}

export function isMcpToolCallableByApp(descriptor: Pick<McpToolDescriptor, "ui">): boolean {
  return descriptor.ui?.visibility?.includes("app") ?? true;
}

export const MCP_APP_STRUCTURED_CONTENT_MAX_CHARS = 64 * 1024;

/** Bounded JSON copy of `structuredContent` for the app's tool-result notification. */
export function boundedStructuredContentJson(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null) return undefined;
  const structured = (output as { structuredContent?: unknown }).structuredContent;
  if (structured === undefined || structured === null) return undefined;
  try {
    const json = JSON.stringify(structured);
    return json.length <= MCP_APP_STRUCTURED_CONTENT_MAX_CHARS ? json : undefined;
  } catch {
    return undefined;
  }
}
