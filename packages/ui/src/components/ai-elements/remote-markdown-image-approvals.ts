import { useSyncExternalStore } from "react";

/**
 * Click-to-load approvals for remote Markdown images.
 *
 * Model output can embed `![](https://host/?data=...)`; fetching it automatically would leak data
 * through the URL without any user action. Remote http(s) images therefore render as a placeholder
 * until the user approves the exact URL, or every image from one host shown so far, for the current
 * conversation. A host approval covers only the exact URLs on that host already shown when the user
 * clicked; a later image from the same host (whose path or query the model may have built from the
 * conversation) asks again (specs/url-provenance-admission.md). Approvals live only in renderer
 * memory and are never persisted.
 */

export interface RemoteMarkdownImageSource {
  url: string;
  host: string;
}

interface ConversationApprovals {
  urls: Set<string>;
  /** Remote image URLs shown as placeholders in this conversation, by host (bounded). */
  shown: Map<string, Set<string>>;
}

const MAX_SHOWN_PER_HOST = 200;

const approvalsByConversation = new Map<string, ConversationApprovals>();
const listeners = new Set<() => void>();
let version = 0;

function conversationKey(conversationId: string | undefined): string {
  return conversationId ?? "";
}

function getApprovals(conversationId: string | undefined): ConversationApprovals {
  const key = conversationKey(conversationId);
  let approvals = approvalsByConversation.get(key);
  if (!approvals) {
    approvals = { urls: new Set(), shown: new Map() };
    approvalsByConversation.set(key, approvals);
  }
  return approvals;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersion(): number {
  return version;
}

/**
 * Returns the remote source when `src` would make the renderer fetch an http(s) URL from another
 * origin. Local sources (relative paths, data:, blob:, orvlet-media:, the renderer's own origin) return null.
 */
export function classifyRemoteMarkdownImageSource(
  src: string,
  baseUrl: string | undefined = typeof window === "undefined" ? undefined : window.location.href,
): RemoteMarkdownImageSource | null {
  const trimmed = src.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (baseUrl) {
    try {
      if (new URL(baseUrl).origin === parsed.origin) return null;
    } catch {
      // An unparsable base cannot make a remote URL same-origin.
    }
  }
  return { url: parsed.href, host: parsed.host };
}

export function isRemoteMarkdownImageApproved(
  conversationId: string | undefined,
  source: RemoteMarkdownImageSource,
): boolean {
  const approvals = approvalsByConversation.get(conversationKey(conversationId));
  return Boolean(approvals?.urls.has(source.url));
}

/** Notes a remote image shown as a placeholder, so a host approval can cover it. No re-render. */
export function noteRemoteMarkdownImageShown(
  conversationId: string | undefined,
  source: RemoteMarkdownImageSource,
): void {
  const approvals = getApprovals(conversationId);
  let urls = approvals.shown.get(source.host);
  if (!urls) {
    urls = new Set();
    approvals.shown.set(source.host, urls);
  }
  if (urls.has(source.url)) return;
  urls.add(source.url);
  if (urls.size > MAX_SHOWN_PER_HOST) urls.delete(urls.values().next().value as string);
}

export function approveRemoteMarkdownImage(
  conversationId: string | undefined,
  source: RemoteMarkdownImageSource,
): void {
  const approvals = getApprovals(conversationId);
  if (approvals.urls.has(source.url)) return;
  approvals.urls.add(source.url);
  notify();
}

/** Approves the exact URLs on `host` shown so far in this conversation; later ones still ask. */
export function approveRemoteMarkdownImageHost(
  conversationId: string | undefined,
  host: string,
): void {
  const approvals = getApprovals(conversationId);
  let added = false;
  for (const url of approvals.shown.get(host) ?? []) {
    if (approvals.urls.has(url)) continue;
    approvals.urls.add(url);
    added = true;
  }
  if (added) notify();
}

/** Test helper: forget every approval. */
export function resetRemoteMarkdownImageApprovals(): void {
  approvalsByConversation.clear();
  notify();
}

export function useRemoteMarkdownImageApproval(
  conversationId: string | undefined,
  source: RemoteMarkdownImageSource | null,
): boolean {
  // The store version only drives re-rendering; approval is read from the store on each render.
  useSyncExternalStore(subscribe, getVersion, getVersion);
  if (!source) return true;
  const approved = isRemoteMarkdownImageApproved(conversationId, source);
  if (!approved) noteRemoteMarkdownImageShown(conversationId, source);
  return approved;
}
