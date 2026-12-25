/**
 * Pure helpers for the Engine page's Prompt cache and Parsers cards
 * (specs/orvlet-engine-cache-and-reasoning.md). Partition ids only: never a key, a salt or prompt text.
 */
import type {
  OrvletEngineParsers,
  OrvletEnginePromptCache,
  OrvletEnginePromptCachePartition,
} from "@orvlet/shared/orvlet-engine-monitor";
import { formatBytes, formatTokens } from "./modelLibraryShared.js";

/** A token count; zero is "0", not the dash `formatTokens` shows for an unknown value. */
function tokens(value: number): string {
  return value === 0 ? "0" : formatTokens(value);
}

/** How many partitions the card lists (the engine reports up to 64). */
export const ENGINE_CACHE_PARTITION_ROWS = 8;

export function partitionLabel(id: string): string {
  return id === "default" ? "No key (shared)" : id;
}

/** Hits of lookups, with the rate: "3 of 4 (75%)"; "No lookups yet" before the first. */
export function hitRateText(hits: number, misses: number): string {
  const lookups = hits + misses;
  if (lookups === 0) return "No lookups yet";
  return `${hits} of ${lookups} (${Math.round((hits / lookups) * 100)}%)`;
}

/** The card's summary line. */
export function cacheSummaryText(cache: OrvletEnginePromptCache): string {
  if (!cache.enabled) return "Prompt reuse is off in this engine.";
  if (!cache.model) return "No model loaded; nothing is kept.";
  if (cache.format === "gguf") return "GGUF models keep no prompt cache between requests.";
  if (cache.entries === 0) return `Nothing kept now (up to ${cache.maximumEntries} partitions).`;
  return `${cache.entries} of ${cache.maximumEntries} partitions kept · ${tokens(cache.tokens)} tokens · ${formatBytes(cache.bytes)}`;
}

export function reuseText(cache: OrvletEnginePromptCache): string {
  return `Hits ${hitRateText(cache.hits, cache.misses)} · reused ${tokens(cache.reusedTokens)} of ${tokens(
    cache.promptTokens,
  )} prompt tokens since the engine started`;
}

export function slotsText(cache: OrvletEnginePromptCache): string | undefined {
  const slots = cache.slots;
  if (!slots) return undefined;
  return slots.count === 0
    ? "No saved cache slots."
    : `${slots.count} saved cache slot${slots.count === 1 ? "" : "s"}, ${formatBytes(slots.bytes)} of ${formatBytes(slots.maximumBytes)}`;
}

/** The partitions the card lists: kept ones first, then the most recently used. */
export function partitionRows(cache: OrvletEnginePromptCache): OrvletEnginePromptCachePartition[] {
  return [...cache.partitions]
    .sort((a, b) => Number(b.retained) - Number(a.retained) || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
    .slice(0, ENGINE_CACHE_PARTITION_ROWS);
}

export interface ParserRow {
  readonly label: string;
  readonly value: string;
}

/** The loaded model's parsers as label/value rows; empty when nothing is loaded. */
export function parserRows(parsers: OrvletEngineParsers | null | undefined): ParserRow[] {
  const loaded = parsers?.loaded;
  if (!loaded) return [];
  const rows: ParserRow[] = [
    { label: "Model", value: `${loaded.model} (${loaded.format.toUpperCase()}${loaded.family ? `, ${loaded.family}` : ""})` },
    {
      label: "Tool calls",
      value: loaded.toolCalls.supported
        ? (loaded.toolCalls.parser ?? "template")
        : `${loaded.toolCalls.parser ?? "none"} (the chat template offers no tools)`,
    },
  ];
  const reasoning = loaded.reasoning;
  rows.push({
    label: "Reasoning",
    value: reasoning
      ? `${reasoning.parser}${reasoning.start ? ` ${reasoning.start} … ${reasoning.end.join(" / ")}` : ""}, ${
          reasoning.switchable ? "switchable" : reasoning.alwaysOn ? "always on" : "fixed"
        }; Stop thinking forces ${forcedEndText(reasoning.forcedEnd)}`
      : "None declared (thinking cannot be turned on)",
  });
  const structured = loaded.structuredOutput;
  rows.push({
    label: "Structured output",
    value: `${structured.method === "grammar" ? "llama.cpp grammar" : "token mask"}${
      structured.vocabulary ? ` over a ${structured.vocabulary} vocabulary` : ""
    }: ${structured.formats.join(", ")}`,
  });
  const patch = loaded.architecturePatch;
  if (patch) {
    rows.push({ label: "Architecture patch", value: `${patch.modelType}: turns also end at ${patch.endTokens.join(", ")}` });
  }
  return rows;
}

function forcedEndText(forcedEnd: string): string {
  switch (forcedEnd) {
    case "budget-transition":
      return "the model's own closing sentence";
    case "llama.cpp-budget":
      return "llama.cpp's closing sequence";
    default:
      return "the end tag";
  }
}
