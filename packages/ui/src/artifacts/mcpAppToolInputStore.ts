// The newest streaming arguments of each tool call, so a view bound to that call can follow them
// (specs/mcp-apps.md, "Streaming tool input", row 1960). Holds the latest value only.
import type { McpAppToolInputPartial } from "./mcpAppToolInputStream.js";

/** What a view opened mid-stream needs once its tool call has finished (row 1960). */
export interface McpAppToolCompletion {
  input: Record<string, unknown>;
  toolResultText?: string;
  structuredContentJson?: string;
  toolFailed?: boolean;
}

const completions = new Map<string, McpAppToolCompletion>();
const completionListeners = new Map<string, Set<(completion: McpAppToolCompletion) => void>>();
const latest = new Map<string, McpAppToolInputPartial>();
const listeners = new Map<string, Set<(partial: McpAppToolInputPartial) => void>>();
const MAX_CALLS = 64;

export const mcpAppToolInputStore = {
  publish(toolCallId: string, partial: McpAppToolInputPartial): void {
    if (!latest.has(toolCallId) && latest.size >= MAX_CALLS) latest.delete(latest.keys().next().value as string);
    latest.set(toolCallId, partial);
    for (const listener of listeners.get(toolCallId) ?? []) listener(partial);
  },
  /** The call's arguments are final: the stream ends. */
  clear(toolCallId: string): void {
    latest.delete(toolCallId);
  },
  /** The call finished: the final arguments and result reach a view that was opened while it streamed. */
  complete(toolCallId: string, completion: McpAppToolCompletion): void {
    if (!completions.has(toolCallId) && completions.size >= MAX_CALLS) completions.delete(completions.keys().next().value as string);
    completions.set(toolCallId, completion);
    for (const listener of completionListeners.get(toolCallId) ?? []) listener(completion);
  },
  /** Delivers the call's completion now when it already happened, else once it does. */
  subscribeCompletion(toolCallId: string, listener: (completion: McpAppToolCompletion) => void): () => void {
    const set = completionListeners.get(toolCallId) ?? new Set();
    set.add(listener);
    completionListeners.set(toolCallId, set);
    const current = completions.get(toolCallId);
    if (current) listener(current);
    return () => {
      set.delete(listener);
      if (set.size === 0) completionListeners.delete(toolCallId);
    };
  },
  /** Delivers the newest value now (when there is one) and every later one. */
  subscribe(toolCallId: string, listener: (partial: McpAppToolInputPartial) => void): () => void {
    const set = listeners.get(toolCallId) ?? new Set();
    set.add(listener);
    listeners.set(toolCallId, set);
    const current = latest.get(toolCallId);
    if (current) listener(current);
    return () => {
      set.delete(listener);
      if (set.size === 0) listeners.delete(toolCallId);
    };
  },
};
