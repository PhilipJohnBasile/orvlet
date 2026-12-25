// A running task follows browser memory deletions and visibility (specs/browser-memory.md): before
// each model turn, BrowserMemorySearch results in its history whose page the user deleted, whose site
// they hid, or that browser memory no longer shows (off, expired) become revoked blocks, and every
// later message that quotes such a page (its address, its title or six consecutive words of it, in a
// reply, its reasoning or tool call input, a summary or the user's own text) loses that part, so the
// task stops carrying it. Main stays the only writer of the store; this only reads it.

import { modelMessageContentToText, type ModelMessageContent, type ModelMessageContentBlock, type ModelToolCall } from "@orvlet/contracts";
import {
  BROWSER_MEMORY_QUOTE_REVOKED_TEXT,
  browserMemoryQuoteFingerprints,
  quotesRevokedBrowserMemory,
  redactRevokedBrowserMemoryBlocks,
  revokedBrowserMemoryBlockBodies,
  visibleBrowserMemoryEntries,
} from "@orvlet/shared/browser-memory";
import { browserMemoryStoreDir, readBrowserMemoryEntries, readBrowserMemoryPolicy } from "@orvlet/shared/browser-memory-node";
import { defaultOrvletDataRoot } from "@orvlet/shared/team-board-node";

import { isRuntimeAttachmentEntry } from "../../agent/message-history.js";
import { BROWSER_MEMORY_SEARCH_TOOL_NAME, markTaskReadBrowserMemory } from "../../tool/handlers/browser-memory-search.js";
import type { AgentRuntimeInternal } from "../internal.js";

type QuoteFingerprints = ReadonlyArray<ReturnType<typeof browserMemoryQuoteFingerprints>>;

/**
 * The message without the parts that quote a revoked page: such text blocks are replaced, such
 * reasoning blocks dropped (a model may not reuse a reasoning block whose text changed), and such
 * tool call inputs replaced by a notice. With `everything`, every such part counts as a quote (the
 * model's reply in the turn that read the page). Returns undefined when nothing changed.
 */
function withoutQuotes<T extends { content: ModelMessageContent; toolCalls?: ModelToolCall[] }>(
  message: T,
  fingerprints: QuoteFingerprints,
  everything = false,
): T | undefined {
  const quotes = (text: string) => (everything ? text.trim().length > 0 : quotesRevokedBrowserMemory(text, fingerprints));
  let changed = false;
  let content = message.content;
  if (typeof content === "string") {
    if (quotes(content)) {
      content = BROWSER_MEMORY_QUOTE_REVOKED_TEXT;
      changed = true;
    }
  } else {
    const blocks: ModelMessageContentBlock[] = [];
    for (const block of content) {
      if (block.type === "reasoning" && quotes(block.text)) {
        changed = true;
        continue;
      }
      if ((block.type === "text" && quotes(block.text)) || (block.type === "file" && block.text !== undefined && quotes(block.text))) {
        changed = true;
        blocks.push({ type: "text", text: BROWSER_MEMORY_QUOTE_REVOKED_TEXT });
        continue;
      }
      blocks.push(block);
    }
    if (changed) content = blocks.length > 0 ? blocks : BROWSER_MEMORY_QUOTE_REVOKED_TEXT;
  }
  let toolCalls = message.toolCalls;
  if (toolCalls?.some((call) => quotes(JSON.stringify(call.input ?? null)))) {
    changed = true;
    toolCalls = toolCalls.map((call) => (quotes(JSON.stringify(call.input ?? null)) ? { ...call, input: { removed: BROWSER_MEMORY_QUOTE_REVOKED_TEXT } } : call));
  }
  if (!changed) return undefined;
  return { ...message, content, ...(toolCalls ? { toolCalls } : {}) };
}

/** Returns how many history entries changed. */
export async function redactRevokedBrowserMemoryHistory(
  runtime: Pick<AgentRuntimeInternal, "messageHistory" | "now"> & { sessionId?: string },
  storeDir: string = browserMemoryStoreDir(defaultOrvletDataRoot()),
): Promise<number> {
  const entries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const isSearchResult = (entry: (typeof entries)[number]) =>
    !isRuntimeAttachmentEntry(entry) && entry.message.role === "tool" && entry.message.toolName === BROWSER_MEMORY_SEARCH_TOOL_NAME;
  if (!entries.some(isSearchResult)) return 0;
  // A task that read browser memory never copies it into project memory (specs/browser-memory.md).
  if (runtime.sessionId) markTaskReadBrowserMemory(String(runtime.sessionId));
  const carries = (entry: (typeof entries)[number]) =>
    isSearchResult(entry) && !isRuntimeAttachmentEntry(entry) && modelMessageContentToText(entry.message.content).includes("<browser_memory ");
  if (!entries.some(carries)) return 0;
  const policy = await readBrowserMemoryPolicy(storeDir);
  const visible = new Set(visibleBrowserMemoryEntries(await readBrowserMemoryEntries(storeDir), policy, runtime.now().getTime()).map((entry) => entry.id));
  let changed = 0;
  const fingerprints: Array<ReturnType<typeof browserMemoryQuoteFingerprints>> = [];
  // After a revoked result, the rest of that turn (until the next user message) was the model
  // working from the page: its replies are removed even when they paraphrase it.
  let inRevokedTurn = false;
  const next = entries.map((entry) => {
    if (isRuntimeAttachmentEntry(entry)) return entry;
    if (carries(entry)) {
      const text = modelMessageContentToText(entry.message.content);
      const bodies = revokedBrowserMemoryBlockBodies(text, visible);
      if (bodies.length === 0) return entry;
      fingerprints.push(...bodies.map(browserMemoryQuoteFingerprints));
      inRevokedTurn = true;
      changed += 1;
      return { ...entry, message: { ...entry.message, content: redactRevokedBrowserMemoryBlocks(text, visible).text } };
    }
    // Later messages that quote a revoked page lose that text, reasoning and tool call input
    // (results of other tools are kept as they are).
    if (entry.message.role === "user") inRevokedTurn = false;
    if (entry.message.role === "tool" || fingerprints.length === 0) return entry;
    const message = withoutQuotes(entry.message, fingerprints, inRevokedTurn && entry.message.role === "assistant");
    if (!message) return entry;
    changed += 1;
    return { ...entry, message };
  });
  if (changed > 0) runtime.messageHistory.replaceMessages(next);
  return changed;
}
