// Shared pieces of the Microsoft Graph and Google clients (specs/account-connectors.md): the
// client interface the Host calls, path normalization under the account's root, HTML to text, and
// the bounded text body.
import {
  ACCOUNT_LIMITS,
  type AccountFileEntry,
  type AccountMailMessage,
  type AccountMailSummary,
  type AccountReadRequest,
  type AccountWriteRequest,
} from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";
import type { FetchLike } from "./httpJson.js";

export interface ClientContext {
  accessToken: string;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

export interface MailSearchResult {
  mailbox: string;
  messages: AccountMailSummary[];
}
export interface MailReadResult {
  mailbox: string;
  message: AccountMailMessage;
}
export interface FilesListResult {
  path: string;
  entries: AccountFileEntry[];
  truncated: boolean;
}
export interface FilesReadResult {
  path: string;
  size: number;
  text: string;
}

/** One service's operations; every method makes bounded requests to that service only. */
export interface AccountServiceClient {
  identity(context: ClientContext): Promise<string>;
  mailSearch(context: ClientContext, request: Extract<AccountReadRequest, { operation: "mail_search" }>): Promise<MailSearchResult>;
  mailRead(context: ClientContext, request: Extract<AccountReadRequest, { operation: "mail_read" }>): Promise<MailReadResult>;
  filesList(context: ClientContext, request: Extract<AccountReadRequest, { operation: "files_list" }>): Promise<FilesListResult>;
  filesRead(context: ClientContext, request: Extract<AccountReadRequest, { operation: "files_read" }>): Promise<FilesReadResult>;
  mailSend(context: ClientContext, request: Extract<AccountWriteRequest, { operation: "mail_send" }>): Promise<{ messageId: string; accepted: string[] }>;
  filesWrite(context: ClientContext, request: Extract<AccountWriteRequest, { operation: "files_write" }>): Promise<{ path: string; size: number }>;
}

/** `a/b/c` without empty, `.` or `..` segments; `""` is the root. */
export function normalizePath(path: string | undefined): string {
  const segments = (path ?? "").split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.some((segment) => segment === ".." || /[\u0000-\u001f\u007f]/u.test(segment))) {
    throw accountError("resource", "The path must stay under the account's root (no .. or control characters).");
  }
  return segments.join("/");
}

export function splitPath(path: string): { folder: string; name: string } {
  const index = path.lastIndexOf("/");
  return index < 0 ? { folder: "", name: path } : { folder: path.slice(0, index), name: path.slice(index + 1) };
}

/** Plain text from HTML: scripts and styles dropped, block boundaries become line breaks, entities decoded. */
export function htmlToText(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/giu, "")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|pre)>/giu, "\n")
    .replace(/<[^>]+>/gu, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (match, code: string) => {
      if (code.startsWith("#x")) return String.fromCodePoint(Number.parseInt(code.slice(2), 16) || 32);
      if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10) || 32);
      return entities[code.toLowerCase()] ?? match;
    })
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** At most `mailBodyChars`, with the truncation flag the result reports. */
export function boundedBody(text: string): { body: string; bodyTruncated: boolean } {
  if (text.length <= ACCOUNT_LIMITS.mailBodyChars) return { body: text, bodyTruncated: false };
  return { body: text.slice(0, ACCOUNT_LIMITS.mailBodyChars), bodyTruncated: true };
}

/** Refuses a file larger than the read bound, naming its size. */
export function assertReadable(size: number, what: string): void {
  if (size > ACCOUNT_LIMITS.fileReadBytes) {
    throw accountError("resource", `${what} is ${size} bytes, larger than the ${ACCOUNT_LIMITS.fileReadBytes / 1_024} KiB a read allows.`);
  }
}

/** Refuses binary content: a NUL byte or invalid UTF-8 is not text. */
export function textFromBytes(bytes: Uint8Array, what: string): string {
  if (bytes.includes(0)) throw accountError("resource", `${what} is binary, which a read does not return.`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw accountError("resource", `${what} is not UTF-8 text, which a read does not return.`);
  }
}

export function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  return Math.min(max, Math.max(1, Math.floor(limit ?? fallback)));
}

/** The RFC 5322 text of a plain-text message, used by services that send raw mail. */
export function buildRawMail(input: { from: string; to: string[]; cc?: string[]; subject: string; body: string; date?: Date; messageId: string }): string {
  const encodeSubject = (value: string) => (/^[\x20-\x7e]*$/u.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`);
  const lines = [
    `From: ${input.from}`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    `Subject: ${encodeSubject(input.subject)}`,
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${input.messageId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(input.body, "utf8").toString("base64").replace(/(.{76})/gu, "$1\r\n"),
  ];
  return lines.join("\r\n");
}
