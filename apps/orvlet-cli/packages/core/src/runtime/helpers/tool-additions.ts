// Deferred tool activation (specs/anthropic-5x-compatibility.md "Deferred tools"): for a model with
// `deferredToolActivation`, every deferrable tool is declared from the first request and a load is a
// history entry, sent as `tool_addition` blocks, so `tools` and the history before it never change.

import { formatToolAdditionMarker, parseToolAdditionMarker } from "@orvlet/contracts";
import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";

/** The tool names a history entry activates, or undefined when it is not a tool-addition entry. */
export function toolAdditionNames(entry: RuntimeMessageEntry): string[] | undefined {
  if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "system") return undefined;
  return typeof entry.message.content === "string" ? parseToolAdditionMarker(entry.message.content) : undefined;
}

/**
 * The entry to add for loaded tools the history does not show as added yet (a new load, or one whose
 * addition compaction, a rewind or a reload removed); undefined when there is none.
 */
export function toolAdditionEntryToAdd(
  entries: readonly RuntimeMessageEntry[],
  loadedNames: readonly string[],
): RuntimeMessageEntry | undefined {
  if (loadedNames.length === 0) return undefined;
  const added = new Set(entries.flatMap((entry) => toolAdditionNames(entry) ?? []));
  const missing = loadedNames.filter((name) => !added.has(name));
  if (missing.length === 0) return undefined;
  return { message: { role: "system", content: formatToolAdditionMarker(missing) } };
}

/** Request entries without tool-addition entries, for a model that does not take them. */
export function withoutToolAdditionEntries(entries: readonly RuntimeMessageEntry[]): readonly RuntimeMessageEntry[] {
  return entries.some((entry) => toolAdditionNames(entry) !== undefined)
    ? entries.filter((entry) => toolAdditionNames(entry) === undefined)
    : entries;
}
