// The composer's view of context staged by MCP Apps of this task (specs/mcp-apps.md, "Stateful
// interactions and negotiated capabilities"): the task's staged contexts from the window's
// mcpAppInstanceStore, the items an included context adds to the message, and include / remove /
// consume. A draft without a task has none; a remote task matches only its own identity and route.
import { useCallback, useMemo } from "react";
import {
  mcpAppInstanceStore,
  useMcpAppStagedContexts,
  type McpAppContextScope,
} from "@/artifacts/mcpAppInstanceStore.js";
import {
  CONVERSATION_SELECTION_MAX_COUNT,
  CONVERSATION_SELECTION_MAX_TOTAL_LENGTH,
} from "@/lib/conversationSelectionReference.js";

/**
 * Included app context joins the message's `# userselect:` block, so it shares that block's joint
 * bounds with the other selection items (8 items, 16,000 characters). Null when the message fits;
 * otherwise the reason it is not sent (nothing is truncated or dropped).
 */
export function mcpAppContextBudgetRefusal(
  otherItems: ReadonlyArray<{ text: string }>,
  appItems: ReadonlyArray<{ text: string }>,
): string | null {
  if (appItems.length === 0) return null;
  const count = otherItems.length + appItems.length;
  if (count > CONVERSATION_SELECTION_MAX_COUNT) {
    return `Not sent: selections and included app context are limited to ${CONVERSATION_SELECTION_MAX_COUNT} items together (this message has ${count}). Exclude or remove some context and send again.`;
  }
  const characters = [...otherItems, ...appItems].reduce((sum, item) => sum + item.text.length, 0);
  if (characters > CONVERSATION_SELECTION_MAX_TOTAL_LENGTH) {
    return `Not sent: selections and included app context are limited to ${CONVERSATION_SELECTION_MAX_TOTAL_LENGTH.toLocaleString("en-US")} characters together (this message has ${characters.toLocaleString("en-US")}). Exclude or remove some context and send again.`;
  }
  return null;
}

export function useComposerMcpAppContext(options: {
  workspaceKey: string;
  remoteSessionId?: string | null;
  sessionId?: string | null;
}) {
  const { workspaceKey, remoteSessionId, sessionId } = options;
  const scope = useMemo<McpAppContextScope | null>(
    () => (sessionId ? { workspaceKey, remoteSessionId: remoteSessionId ?? null, taskId: sessionId } : null),
    [remoteSessionId, sessionId, workspaceKey],
  );
  const entries = useMcpAppStagedContexts(scope);
  const included = useMemo(() => entries.filter((entry) => entry.included), [entries]);
  const includedItems = useMemo(() => included.map((entry) => entry.item), [included]);
  const includedSequences = useMemo(
    () => included.map(({ instanceKey, sequence }) => ({ instanceKey, sequence })),
    [included],
  );
  const setIncluded = useCallback(
    (instanceKey: string, value: boolean) => {
      if (scope) mcpAppInstanceStore.setIncluded(scope, instanceKey, value);
    },
    [scope],
  );
  const remove = useCallback(
    (instanceKey: string) => {
      if (scope) mcpAppInstanceStore.remove(scope, instanceKey);
    },
    [scope],
  );
  /** After a successful send: the sent contexts are removed; newer ones stay staged. */
  const consume = useCallback(
    (sent: ReadonlyArray<{ instanceKey: string; sequence: number }>) => {
      if (scope) mcpAppInstanceStore.consume(scope, sent);
    },
    [scope],
  );
  return useMemo(
    () => ({ entries, includedItems, includedSequences, setIncluded, remove, consume }),
    [consume, entries, includedItems, includedSequences, remove, setIncluded],
  );
}
