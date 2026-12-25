// specs/agent-memory.md, "Extraction never reads outside content as user intent": the memory
// extraction agent receives the conversation without any outside content added through ACP
// external content, without the replies of turns that outside content started, and without a
// compaction summary derived from it (specs/model-context-compaction.md, "Summary provenance").
// A later ordinary window therefore cannot carry earlier outside text into persistent memory.
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  legacyUntrustedIngestionKind,
  type UntrustedContentKind,
} from "../../memory/untrusted-ingestion.js";

/** Outside content itself, or a summary built from history that held it. */
export function isExternalDerivedEntry(entry: RuntimeMessageEntry): boolean {
  return entry.metadata?.source === "external_content" || entry.derivedFromExternalContent === true;
}

/** Whether a history (for example the history a compaction summarizes) holds outside content. */
export function holdsExternalContent(entries: readonly RuntimeMessageEntry[]): boolean {
  return entries.some(isExternalDerivedEntry);
}

function isUserMessage(entry: RuntimeMessageEntry): boolean {
  return entry.kind !== "attachment" && entry.message.role === "user";
}

/** Row 1978: the persisted effect marker, or the legacy name for pre-marker history. */
export function entryUntrustedContent(entry: RuntimeMessageEntry): UntrustedContentKind | undefined {
  if (entry.kind === "attachment" || entry.message.role !== "tool") return undefined;
  return (
    entry.untrustedContent ??
    (entry.message.toolName ? legacyUntrustedIngestionKind(entry.message.toolName) : undefined)
  );
}

/** The entries the extraction agent may see. */
export function entriesForMemoryExtraction(entries: readonly RuntimeMessageEntry[]): RuntimeMessageEntry[] {
  const kept: RuntimeMessageEntry[] = [];
  let insideExternalTurn = false;
  // Row 1978: an assistant reply after an untrusted result paraphrases that result; it stays
  // marked and is dropped until the next user message. The marker survives restarts.
  let untrustedTurn: UntrustedContentKind | undefined;
  for (const entry of entries) {
    if (isExternalDerivedEntry(entry)) {
      // A started external turn's replies and tool results are its outside content's work too.
      if (entry.metadata?.inputPresentation === "external_content") insideExternalTurn = true;
      continue;
    }
    if (isUserMessage(entry)) {
      untrustedTurn = undefined;
      kept.push(entry);
      insideExternalTurn = false;
      continue;
    }
    const untrusted = entryUntrustedContent(entry);
    if (untrusted) {
      // File, shell, web and MCP results may carry injected memory text; the extraction agent
      // cannot ask the user, so it never sees them (specs/agent-memory.md, "Untrusted content").
      untrustedTurn = untrusted;
      continue;
    }
    if (untrustedTurn && entry.kind !== "attachment" && entry.message.role === "assistant") {
      continue;
    }
    if (insideExternalTurn) {
      if (!isUserMessage(entry)) continue;
      insideExternalTurn = false;
    }
    kept.push(entry);
  }
  return kept;
}

/** Compaction marks its summary when the summarized history held outside content. */
export function markSummaryDerivedFromExternalContent(
  summaryEntry: RuntimeMessageEntry,
  summarizedEntries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry {
  return holdsExternalContent(summarizedEntries) ? { ...summaryEntry, derivedFromExternalContent: true } : summaryEntry;
}
