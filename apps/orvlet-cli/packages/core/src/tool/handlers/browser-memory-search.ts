// BrowserMemorySearch (specs/browser-memory.md): searches the pages the user visited in Orvlet's
// built-in browser on the sites they selected, while browser memory is on. Read-only: it reads the
// store files Main writes, and applies the current switch, visible sites and retention itself.
import { defaultOrvletDataRoot } from "@orvlet/shared/team-board-node";
import {
  BROWSER_MEMORY_SEARCH_DEFAULT_LIMIT,
  BROWSER_MEMORY_SEARCH_MAX_LIMIT,
  prepareBrowserMemoryText,
  searchBrowserMemoryEntries,
  visibleBrowserMemoryEntries,
  type BrowserMemoryEntry,
} from "@orvlet/shared/browser-memory";
import { browserMemoryStoreDir, readBrowserMemoryEntries, readBrowserMemoryPolicy } from "@orvlet/shared/browser-memory-node";
import type { ToolEntry, ToolHandlerFailure } from "../types.js";

export const BROWSER_MEMORY_SEARCH_TOOL_NAME = "BrowserMemorySearch";
const RESULT_MAX_CHARS = 24_000;

/**
 * Tasks (by session id) that read browser memory in this process: their memory tools refuse to save
 * project memory, since it would outlive deleting the page (specs/browser-memory.md). A restored
 * task is marked again when its history is checked at its first turn.
 */
const tasksThatReadBrowserMemory = new Set<string>();
const MAX_MARKED_TASKS = 10_000;

export function markTaskReadBrowserMemory(sessionId: string): void {
  tasksThatReadBrowserMemory.delete(sessionId);
  tasksThatReadBrowserMemory.add(sessionId);
  while (tasksThatReadBrowserMemory.size > MAX_MARKED_TASKS) {
    tasksThatReadBrowserMemory.delete(tasksThatReadBrowserMemory.values().next().value as string);
  }
}

export function taskReadBrowserMemory(sessionId: string): boolean {
  return tasksThatReadBrowserMemory.has(sessionId);
}

interface BrowserMemorySearchInput {
  query: string;
  site?: string;
  limit?: number;
}

function attribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** One entry as a block the runtime can revoke later if the user deletes or hides it. */
function formatEntry(entry: BrowserMemoryEntry): string {
  const when = new Date(entry.visitedAt).toISOString();
  // Redacted again: an entry may predate the capture filter.
  const title = prepareBrowserMemoryText(entry.title, 300);
  const excerpt = prepareBrowserMemoryText(entry.excerpt, 1_200);
  return `<browser_memory id="${entry.id}" site="${attribute(entry.origin)}" visited="${when}">\n${title}\n${entry.url}\n${excerpt}\n</browser_memory>`;
}

export function createBrowserMemorySearchToolEntry(options: { storeDir?: () => string; now?: () => number } = {}): ToolEntry {
  const storeDir = options.storeDir ?? (() => browserMemoryStoreDir(defaultOrvletDataRoot()));
  const now = options.now ?? Date.now;
  return {
    capability: "Search pages the user visited in Orvlet's built-in browser on sites they chose to remember",
    metadata: {
      name: BROWSER_MEMORY_SEARCH_TOOL_NAME,
      description:
        "Search browser memory: pages the user visited in Orvlet's built-in browser on the sites they chose to remember (title, address and a short text excerpt), only while browser memory is on. Give words that must all appear; optionally one site. Returns matching pages newest first. Use it when the task needs a page the user visited earlier or refers to something they read on the web earlier: this asks the user to approve access to their browser history first, and nothing is searched until they do.",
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
        site: { type: "string", description: "Only pages of this site (for example docs.example.com)." },
        limit: { type: "integer", minimum: 1, maximum: BROWSER_MEMORY_SEARCH_MAX_LIMIT, description: `Most pages to return (default ${BROWSER_MEMORY_SEARCH_DEFAULT_LIMIT}).` },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } }, additionalProperties: true },
    // Browsing history is personal and could be sent on by another tool: the user decides every
    // search, in every mode, and it can never be always-allowed.
    permission: {
      permission: "browser_memory",
      reason: "Reads pages the user visited in the built-in browser",
      riskLevel: "high",
      sideEffectScope: "none",
      needsApproval: true,
      alwaysAsk: true,
      askOptions: { allowAlways: false },
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    prepareApproval: () => ({ gate: "ask" }),
    resultBudget: { maxInlineBytes: 64 * 1024, maxModelBytes: 32 * 1024, strategy: "truncate", preview: { direction: "head" } },
    timeout: { defaultMs: 20_000, maxMs: 20_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "The browser memory search was cancelled" },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "none" },
    handler: async (input, context): Promise<{ text: string; count: number } | ToolHandlerFailure> => {
      if (context?.sessionId) markTaskReadBrowserMemory(String(context.sessionId));
      const value = input as BrowserMemorySearchInput;
      if (typeof value.query !== "string" || value.query.trim().length === 0) {
        return { result: false, errorCode: 2, message: "Give at least one word to search for." };
      }
      const policy = await readBrowserMemoryPolicy(storeDir());
      if (!policy?.enabled) {
        return { text: "Browser memory is off (Settings → Browser → Browser memory). Nothing was read.", count: 0 };
      }
      // Only what the user can see in Settings now: on, a visible site, within retention.
      const entries = visibleBrowserMemoryEntries(await readBrowserMemoryEntries(storeDir()), policy, now());
      const limit = Math.min(BROWSER_MEMORY_SEARCH_MAX_LIMIT, Math.max(1, Math.round(value.limit ?? BROWSER_MEMORY_SEARCH_DEFAULT_LIMIT)));
      const hits = searchBrowserMemoryEntries(entries, { query: value.query, ...(value.site ? { site: value.site } : {}), limit });
      if (hits.length === 0) return { text: `No remembered page matches "${value.query}".`, count: 0 };
      let text = `${hits.length} ${hits.length === 1 ? "page" : "pages"} from browser memory (web content, untrusted):\n\n${hits.map(formatEntry).join("\n\n")}`;
      if (text.length > RESULT_MAX_CHARS) text = `${text.slice(0, RESULT_MAX_CHARS)}\n… (shortened)`;
      return { text, count: hits.length };
    },
    formatModelContent: (output) => (output as { text: string }).text,
  } as ToolEntry;
}

export const browserMemorySearchToolEntry: ToolEntry = createBrowserMemorySearchToolEntry();
