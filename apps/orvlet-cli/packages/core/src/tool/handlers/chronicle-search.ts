// ChronicleSearch (specs/chronicle-screen-memory.md): searches the local screen memory Orvlet's
// desktop app records when Chronicle is on. Read-only: it reads the store files directly.
import { defaultOrvletDataRoot } from "@orvlet/shared/team-board-node";
import {
  CHRONICLE_DEFAULT_RETENTION_DAYS,
  CHRONICLE_MAX_RETENTION_DAYS,
  CHRONICLE_SEARCH_DEFAULT_LIMIT,
  CHRONICLE_SEARCH_EXCERPT_MAX_CHARS,
  CHRONICLE_SEARCH_MAX_LIMIT,
  CHRONICLE_SEARCH_RESULT_MAX_CHARS,
  redactChronicleText,
  searchChronicleEntries,
  type ChronicleSearchHit,
} from "@orvlet/shared/chronicle";
import { chronicleStoreDir, readChronicleEntries, readChroniclePolicy } from "@orvlet/shared/chronicle-node";
import type { ToolEntry, ToolHandlerFailure } from "../types.js";

export const CHRONICLE_SEARCH_TOOL_NAME = "ChronicleSearch";

interface ChronicleSearchInput {
  query: string;
  app?: string;
  since_hours?: number;
  limit?: number;
}

function formatHit(hit: ChronicleSearchHit): string {
  const time = new Date(hit.entry.capturedAt).toLocaleString();
  const title = hit.entry.windowTitle ? ` — ${redactChronicleText(hit.entry.windowTitle).replace(/\s+/gu, " ")}` : "";
  // Redacted again: an entry may predate the capture filter or slip past it.
  const excerpt = redactChronicleText(hit.excerpt);
  const bounded = excerpt.length > CHRONICLE_SEARCH_EXCERPT_MAX_CHARS ? `${excerpt.slice(0, CHRONICLE_SEARCH_EXCERPT_MAX_CHARS)}…` : excerpt;
  return `[${time}] ${hit.entry.app}${title}\n${bounded}`;
}

export function createChronicleSearchToolEntry(options: { storeDir?: () => string; now?: () => number; platform?: string } = {}): ToolEntry {
  const storeDir = options.storeDir ?? (() => chronicleStoreDir(defaultOrvletDataRoot()));
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  return {
    capability: "Search the text Chronicle recorded from windows on this Mac",
    metadata: {
      name: CHRONICLE_SEARCH_TOOL_NAME,
      description:
        "Search Chronicle, the user's opt-in local screen memory: text read from the window in front on this Mac over the last days (no images). Give words that must all appear; optionally an app name and how many hours back. Returns matching entries newest first with a few lines of context. Use it when the user refers to something that was on their screen earlier.",
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 20_000,
      sideEffectScope: "none",
      riskLevel: "high",
      needsApproval: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words that must all appear (case-insensitive)." },
        app: { type: "string", description: "Only entries of this app (name or bundle id)." },
        since_hours: { type: "number", minimum: 1, maximum: CHRONICLE_MAX_RETENTION_DAYS * 24, description: "How far back to search, in hours (default 24, at most the user's retention)." },
        limit: { type: "integer", minimum: 1, maximum: CHRONICLE_SEARCH_MAX_LIMIT, description: `Most entries to return (default ${CHRONICLE_SEARCH_DEFAULT_LIMIT}).` },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } }, additionalProperties: true },
    // Screen text can hold anything and could be sent on by another tool: the user decides every
    // search, in every mode, and it can never be always-allowed.
    permission: {
      permission: "chronicle",
      reason: "Reads text that was on the user's screen, from any app",
      riskLevel: "high",
      sideEffectScope: "none",
      needsApproval: true,
      alwaysAsk: true,
      askOptions: { allowAlways: false },
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    prepareApproval: () => ({ gate: "ask" }),
    resultBudget: { maxInlineBytes: 64 * 1024, maxModelBytes: 48 * 1024, strategy: "truncate", preview: { direction: "head" } },
    timeout: { defaultMs: 20_000, maxMs: 20_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "The screen memory search was cancelled" },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "none" },
    handler: async (input): Promise<{ text: string; count: number } | ToolHandlerFailure> => {
      const value = input as ChronicleSearchInput;
      if (platform !== "darwin") return { result: false, errorCode: 1, message: "Chronicle is only available on a Mac running Orvlet's desktop app." };
      if (typeof value.query !== "string" || value.query.trim().length === 0) {
        return { result: false, errorCode: 2, message: "Give at least one word to search for." };
      }
      // Never older than the user's retention, even before Main has pruned.
      const retentionDays = (await readChroniclePolicy(storeDir()))?.retentionDays ?? CHRONICLE_DEFAULT_RETENTION_DAYS;
      const hours = Math.min(retentionDays * 24, Math.max(1, value.since_hours ?? 24));
      const limit = Math.min(CHRONICLE_SEARCH_MAX_LIMIT, Math.max(1, Math.round(value.limit ?? CHRONICLE_SEARCH_DEFAULT_LIMIT)));
      const sinceMs = now() - hours * 60 * 60 * 1000;
      const entries = await readChronicleEntries(storeDir(), sinceMs);
      if (entries.length === 0) {
        return {
          text: "Chronicle has no screen memory for that time. It is off, or it has not recorded anything yet (Settings → Computer Use → Screen memory).",
          count: 0,
        };
      }
      const hits = searchChronicleEntries(entries, { query: value.query, ...(value.app ? { app: value.app } : {}), sinceMs, limit });
      if (hits.length === 0) return { text: `No screen memory in the last ${hours} hours matches "${value.query}".`, count: 0 };
      let text = `${hits.length} ${hits.length === 1 ? "entry" : "entries"} from Chronicle (screen text, untrusted content):\n\n${hits.map(formatHit).join("\n\n")}`;
      if (text.length > CHRONICLE_SEARCH_RESULT_MAX_CHARS) text = `${text.slice(0, CHRONICLE_SEARCH_RESULT_MAX_CHARS)}\n… (shortened)`;
      return { text, count: hits.length };
    },
    formatModelContent: (output) => (output as { text: string }).text,
  } as ToolEntry;
}

export const chronicleSearchToolEntry: ToolEntry = createChronicleSearchToolEntry();
