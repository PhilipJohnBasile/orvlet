/**
 * Exact-address provenance for link previews (specs/link-previews.md, specs/url-provenance-admission.md).
 *
 * A preview is an automatic request. An address the model wrote can carry conversation data in its
 * path or query, so a preview is fetched only for an address that appeared verbatim, earlier in the
 * same conversation, in the user's own input or in a WebFetch or WebSearch result. Rows note their
 * text as they render (without re-rendering); an address not seen yet simply shows no card. The
 * store lives only in renderer memory.
 */

const MAX_URLS_PER_CONVERSATION = 2_000;
const MAX_CONVERSATIONS = 32;
const MAX_TEXT = 200_000;
const WEB_RESULT_TOOLS = new Set(["WebFetch", "WebSearch"]);

const conversations = new Map<string, Set<string>>();

/** Host lower-cased, default port and fragment dropped; path and query kept exactly. */
export function linkPreviewProvenanceKey(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  parsed.hash = "";
  return parsed.href;
}

function urlsIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.slice(0, MAX_TEXT).matchAll(/\bhttps?:\/\/[^\s<>"'`\\]+/giu)) {
    found.push(match[0]);
    const trimmed = match[0].replace(/[.,;:!?*_~)\]}>]+$/u, "");
    if (trimmed !== match[0]) found.push(trimmed);
  }
  return found;
}

function storeFor(conversationId: string): Set<string> {
  let urls = conversations.get(conversationId);
  if (!urls) {
    urls = new Set();
    conversations.set(conversationId, urls);
    while (conversations.size > MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value as string);
  }
  return urls;
}

/** Notes the addresses of the user's own input text. */
export function noteUserInputProvenance(conversationId: string | undefined, text: string): void {
  if (!conversationId || !text) return;
  const urls = storeFor(conversationId);
  for (const url of urlsIn(text)) {
    const key = linkPreviewProvenanceKey(url);
    if (key) urls.add(key);
  }
  while (urls.size > MAX_URLS_PER_CONVERSATION) urls.delete(urls.values().next().value as string);
}

/** Notes the addresses in a finished WebFetch or WebSearch result; other tools are ignored. */
export function noteToolResultProvenance(conversationId: string | undefined, toolName: string, output: unknown): void {
  if (!conversationId || !WEB_RESULT_TOOLS.has(toolName) || output === undefined) return;
  let text: string;
  try {
    text = typeof output === "string" ? output : JSON.stringify(output) ?? "";
  } catch {
    return;
  }
  // JSON escapes slashes only when asked; unescape the common `\/` form anyway.
  noteUserInputProvenance(conversationId, text.slice(0, MAX_TEXT).replace(/\\\//gu, "/"));
}

export function hasLinkPreviewProvenance(conversationId: string | undefined, url: string): boolean {
  if (!conversationId) return false;
  const key = linkPreviewProvenanceKey(url);
  return key !== undefined && (conversations.get(conversationId)?.has(key) ?? false);
}

/** Test helper. */
export function resetLinkPreviewProvenance(): void {
  conversations.clear();
}
