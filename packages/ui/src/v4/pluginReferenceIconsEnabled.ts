// Plugin-reference icons enablement for SessionPane
// (extracted from SessionPane.tsx, row 3494). Pure: only
// checks catalog readiness and user rows; no pane state is
// written.
import type { ConversationStoreStatus } from "@/v4/conversationProjectionStore.js";
import { hasPluginReferenceUserRows, isSessionPluginCatalogReady } from "@/v4/pluginReferenceIconProjection.js";

export interface PluginReferenceIconsEnabledInput {
  state: { status: ConversationStoreStatus };
  sessionId: string | null;
  snapshot: { sessionId?: string | null; rows: { window?: readonly { kind: string; text?: string }[] } } | null | undefined;
}

export function resolvePluginReferenceIconsEnabled({ state, sessionId, snapshot }: PluginReferenceIconsEnabledInput) {
  const pluginReferenceIconsEnabled =
    isSessionPluginCatalogReady(state.status, sessionId, snapshot?.sessionId) &&
    hasPluginReferenceUserRows(snapshot?.rows.window ?? []);
  return { pluginReferenceIconsEnabled };
}
