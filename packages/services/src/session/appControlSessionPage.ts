import { createHmac } from "node:crypto";
import type { ColdPageScope, ColdTaskMessage, ColdTaskMessagesResult } from "./appControlSessionTypes.js";

const stale = (): ColdTaskMessagesResult => ({
  ok: false,
  code: "stale_cursor",
  message: "The session cursor is invalid or the saved history changed.",
});

// Authenticate only the original visible prefix. Later appends belong to the next fresh read.
export function projectSessionPage(
  scope: ColdPageScope,
  sessionId: string,
  revert: string | null,
  visible: ColdTaskMessage[],
  limit: number,
  cursor?: string,
): ColdTaskMessagesResult {
  const match = cursor?.match(/^1\.(\d{1,6})\.(\d{1,6})\.(\d{1,9})\.([a-f0-9]{64})$/u);
  if (cursor !== undefined && !match) return stale();
  const count = match ? Number(match[1]) : visible.length;
  let index = match ? Number(match[2]) : 0;
  let offset = match ? Number(match[3]) : 0;
  if (
    count > visible.length ||
    (match && (index >= count || offset >= visible[index]!.text.length))
  )
    return stale();
  const { workspace, callerId, signingKey } = scope;
  const hmac = createHmac("sha256", signingKey).update(
    JSON.stringify([
      workspace.workspaceKey,
      workspace.workspacePath,
      workspace.remoteSessionId,
      callerId,
      sessionId,
      revert,
    ]),
  );
  for (let i = 0; i < count; i++) hmac.update(JSON.stringify(visible[i]));
  const snapshot = hmac.digest();
  const position = () => {
    const prefix = ["1", count, index, offset].join(".");
    return prefix + "." + createHmac("sha256", snapshot).update(prefix).digest("hex");
  };
  if (match && position() !== cursor) return stale();
  const messages: ColdTaskMessage[] = [];
  const header = { sessionId, messages, totalVisibleCount: count, coldRead: true as const };
  let budget =
    12_000 -
    Buffer.byteLength(JSON.stringify({ ...header, nextCursor: "x".repeat(100), hasMore: false }));
  while (index < count && messages.length < limit) {
    const row = visible[index]!;
    const slice = (length: number) => ({
      ...row,
      text: row.text.slice(offset, offset + length),
      ...(offset ? { offset } : {}),
      ...(offset + length < row.text.length ? { continued: true } : {}),
    });
    const size = (length: number) => Buffer.byteLength(JSON.stringify(slice(length))) + 1;
    let length = Math.min(row.text.length - offset, 12_000);
    if (size(length) > budget) {
      if (messages.length) break;
      let low = 0;
      while (low < length) {
        const middle = Math.ceil((low + length) / 2);
        if (size(middle) <= budget) low = middle;
        else length = middle - 1;
      }
      if (/[\uD800-\uDBFF]/u.test(row.text.charAt(offset + length - 1))) length--;
    }
    if (length <= 0)
      return {
        ok: false,
        code: "unavailable",
        message: "A session message exceeds the page budget.",
      };
    budget -= size(length);
    messages.push(slice(length));
    offset += length;
    if (offset < row.text.length) break;
    index++;
    offset = 0;
  }
  return {
    ok: true,
    ...header,
    hasMore: index < count,
    nextCursor: index < count ? position() : null,
  };
}
