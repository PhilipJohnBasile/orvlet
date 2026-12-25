// Summary provenance (specs/model-context-compaction.md): whether a stored compaction summary was
// built from history that held outside content (specs/acp.md, "External content"). Compaction
// persists the decision on the summary message; hydration restores it, and classifies a summary
// stored before the member existed from the persisted session, failing closed when it cannot.
import { isExternalRuntimeInputPresentation, type MessageWithParts } from "@orvlet/contracts";
import { isActiveCompactionBoundaryPart } from "./compact-session.js";

/** Message `metadata` member written with every new summary. */
export const COMPACT_SUMMARY_PROVENANCE_KEY = "compactSummaryProvenance";
const COMPACT_SUMMARY_PROVENANCE_VERSION = 1;

export function compactSummaryProvenanceMetadata(derivedFromExternalContent: boolean): Record<string, unknown> {
  return { [COMPACT_SUMMARY_PROVENANCE_KEY]: { version: COMPACT_SUMMARY_PROVENANCE_VERSION, derivedFromExternalContent } };
}

/** The stored decision; undefined for a summary stored before provenance existed or an unknown form. */
export function storedCompactSummaryProvenance(message: MessageWithParts): boolean | undefined {
  const metadata = message.info.metadata as Record<string, unknown> | undefined;
  const value = metadata?.[COMPACT_SUMMARY_PROVENANCE_KEY];
  if (!value || typeof value !== "object") return undefined;
  const { version, derivedFromExternalContent } = value as { version?: unknown; derivedFromExternalContent?: unknown };
  return version === COMPACT_SUMMARY_PROVENANCE_VERSION && typeof derivedFromExternalContent === "boolean"
    ? derivedFromExternalContent
    : undefined;
}

export function isCompactSummaryMessage(message: MessageWithParts): boolean {
  return message.info.role === "user" && message.parts.some(isActiveCompactionBoundaryPart);
}

function isOutsideContentMessage(message: MessageWithParts): boolean {
  if (message.info.role !== "user") return false;
  const metadata = message.info.metadata as Record<string, unknown> | undefined;
  return isExternalRuntimeInputPresentation(metadata?.inputPresentation);
}

function lastSummarizedMessageId(message: MessageWithParts): string | undefined {
  for (const part of message.parts) {
    if (part.type !== "compaction" || !isActiveCompactionBoundaryPart(part)) continue;
    const id = part.compactBoundary?.lastSummarizedMessageId ?? part.tail_start_id;
    if (id) return String(id);
  }
  return undefined;
}

/**
 * Taint of every compaction summary in a session's persisted messages (all branches, stored order),
 * computed in one forward pass. A stored decision is trusted. A legacy summary is tainted when
 * outside content or a tainted summary precedes it, and also when its boundary or the last
 * summarized message is missing, because then its history cannot be checked (fail closed).
 */
export function classifyCompactSummaryTaint(messages: readonly MessageWithParts[]): ReadonlyMap<string, boolean> {
  const taint = new Map<string, boolean>();
  const seenIds = new Set<string>();
  let outsideContentSeen = false;
  let taintedSummarySeen = false;
  for (const message of messages) {
    const id = String(message.info.id);
    if (isCompactSummaryMessage(message)) {
      const stored = storedCompactSummaryProvenance(message);
      let tainted: boolean;
      if (stored !== undefined) {
        tainted = stored;
      } else {
        const lastSummarized = lastSummarizedMessageId(message);
        const historyAvailable = lastSummarized !== undefined && seenIds.has(lastSummarized);
        tainted = !historyAvailable || outsideContentSeen || taintedSummarySeen;
      }
      taint.set(id, tainted);
      if (tainted) taintedSummarySeen = true;
    } else if (isOutsideContentMessage(message)) {
      outsideContentSeen = true;
    }
    seenIds.add(id);
  }
  return taint;
}
