import { resolvePluginIconSource } from "@/lib/pluginIconSource.js";
import type { OrvletPluginReferenceCatalogEntry } from "@orvlet/shared";
import type { ConversationStoreStatus } from "@/v4/conversationProjectionStore.js";

export function isSessionPluginCatalogReady(
  projectionStatus: ConversationStoreStatus,
  sessionId: string | null,
  snapshotSessionId: string | null | undefined,
): boolean {
  return Boolean(projectionStatus === "live" && sessionId && snapshotSessionId === sessionId);
}

export function hasPluginReferenceUserRows(
  rows: readonly { kind: string; text?: string }[],
): boolean {
  return rows.some((row) => row.kind === "userInput" && row.text?.includes("(plugin://"));
}

/**
 * Display-only project for a Plugin chip that has already been sent.
 *
 * History is repaired and displayed only from the canonical stable ID; if workspace
 * authority is misused, it will show, in the Session after the Plugin opens, data that does not belong to your own identity boundaries.
 * Only a clear Session authority can build the icon map; the rest all fail closed together.
 */
export function buildSessionPluginIconMap(
  authority: "session" | "workspace" | null,
  entries: readonly OrvletPluginReferenceCatalogEntry[],
): ReadonlyMap<string, string> {
  if (authority !== "session") {
    return new Map();
  }

  const iconById = new Map<string, string>();
  for (const entry of entries) {
    const icon = resolvePluginIconSource(entry.pluginId, entry.icon);
    if (icon) {
      iconById.set(entry.pluginId, icon);
    }
  }
  return iconById;
}
