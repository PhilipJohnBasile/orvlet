// WebFetch call receipts (specs/dynamic-workflows.md, "WebFetch receipts"; specs/source-triangulation.md).
// Every WebFetch call that returns records what was actually requested and what the page said (the
// extracted page text, not the side model's answer), per session, in this process's memory only. A
// dynamic workflow reads its actors' receipts with `web.fetchReceipts()`, so a script can check that a
// cited URL was really fetched and that a quote is really on that page. Nothing is written to disk.

/** One completed WebFetch call, as the page was actually returned. */
export interface WebFetchReceipt {
  /** The URL the call asked for, exactly as given. */
  readonly url: string;
  /** The URL the content came from after same-host redirects. */
  readonly finalUrl: string;
  /** HTTP status of the final response (a cross-host redirect reports its 3xx status). */
  readonly status: number;
  /** True only when page content was returned (2xx, not a redirect notice or an HTTP error). */
  readonly ok: boolean;
  /** The extracted page text the side model read (empty unless ok); at most {@link WEBFETCH_RECEIPT_MAX_TEXT_CHARS}. */
  readonly text: string;
  /** True when the page text was longer than the receipt keeps. */
  readonly truncated: boolean;
}

/** Characters of page text kept per receipt. */
export const WEBFETCH_RECEIPT_MAX_TEXT_CHARS = 64 * 1024;
/** Receipts kept per session (oldest first out). */
export const WEBFETCH_RECEIPT_MAX_PER_SESSION = 64;
/** Sessions with receipts kept (least recently written first out). */
const MAX_SESSIONS = 256;

const receipts = new Map<string, WebFetchReceipt[]>();

export function recordWebFetchReceipt(
  sessionId: string,
  receipt: Omit<WebFetchReceipt, "text" | "truncated"> & { text: string },
): void {
  if (!sessionId) return;
  const text = receipt.ok ? receipt.text : "";
  const entry: WebFetchReceipt = {
    url: receipt.url,
    finalUrl: receipt.finalUrl,
    status: receipt.status,
    ok: receipt.ok,
    text: text.length > WEBFETCH_RECEIPT_MAX_TEXT_CHARS ? text.slice(0, WEBFETCH_RECEIPT_MAX_TEXT_CHARS) : text,
    truncated: text.length > WEBFETCH_RECEIPT_MAX_TEXT_CHARS,
  };
  const list = receipts.get(sessionId) ?? [];
  receipts.delete(sessionId);
  list.push(entry);
  while (list.length > WEBFETCH_RECEIPT_MAX_PER_SESSION) list.shift();
  receipts.set(sessionId, list);
  while (receipts.size > MAX_SESSIONS) {
    const oldest = receipts.keys().next();
    if (oldest.done === true) break;
    receipts.delete(oldest.value);
  }
}

/** The receipts of the given sessions, in call order per session. */
export function webFetchReceiptsForSessions(sessionIds: Iterable<string>): Array<WebFetchReceipt & { sessionId: string }> {
  const result: Array<WebFetchReceipt & { sessionId: string }> = [];
  for (const sessionId of sessionIds) {
    for (const receipt of receipts.get(sessionId) ?? []) result.push({ ...receipt, sessionId });
  }
  return result;
}

/** Every session's receipts (tests only: real-model acceptance runs check quotes against the fetched text). */
export function allWebFetchReceiptsForTests(): Array<WebFetchReceipt & { sessionId: string }> {
  return webFetchReceiptsForSessions(receipts.keys());
}

export function clearWebFetchReceiptsForTests(): void {
  receipts.clear();
}
