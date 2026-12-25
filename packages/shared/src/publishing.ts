// Publishing to destinations the user owns (specs/publishing.md): shared types and the pure
// preview/secret scan used by both the dialog and the Host (which re-checks before sending).
import { redactSecretText, redactSecretTextWithCount } from "./secret-text-redaction.js";

export const PUBLISH_MAX_FILES = 100;
export const PUBLISH_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export const PUBLISH_GIST_MAX_FILE_BYTES = 1024 * 1024;
export const PUBLISH_PREVIEW_MAX_CHARS = 20_000;

export type PublishDestination =
  | { id: string; kind: "gist"; host: string; name: string; createdAt: number }
  | { id: string; kind: "folder"; path: string; name: string; baseUrl?: string; createdAt: number };

export type PublishDestinationInput =
  | { kind: "gist"; host?: string }
  | { kind: "folder"; path: string; name?: string; baseUrl?: string };

export type PublishSubject =
  | { type: "conversation"; taskId: string }
  | { type: "artifact"; taskId: string; artifactId: string; versionHash: string }
  /** An Orvlet Engine benchmark receipt (specs/publishing.md, "Benchmark receipt"). */
  | { type: "benchmark"; model: string; createdAt: string };

export interface PublishFileInput {
  /** Relative path with `/` separators. */
  path: string;
  dataBase64: string;
}

export interface PublishRecord {
  id: string;
  destinationId: string;
  destinationName: string;
  kind: "gist" | "folder";
  subject: PublishSubject;
  title: string;
  /** Gist `html_url`, the base URL link, or the published entry file path. */
  link: string;
  /** Gist id and host, or the folder the files were written to. */
  target: { gistId: string; host: string } | { folder: string };
  files: Array<{ path: string; sha256: string }>;
  createdAt: number;
  revokedAt?: number;
  /** Files a folder revoke left in place because they changed after publishing. */
  keptFiles?: string[];
}

export interface PublishRequest {
  destinationId: string;
  title: string;
  subject: PublishSubject;
  /** First file is the entry (the link points at it for folders). */
  files: PublishFileInput[];
  /** Required when the scan found secret-like values: they are replaced by [REDACTED]. */
  acceptRedaction: boolean;
}

export interface PublishScannedFile {
  path: string;
  bytes: number;
  binary: boolean;
  redactions: number;
  /** Redacted text for text files (what is published). */
  text?: string;
}

export interface PublishScan {
  /** The title as it is sent (after redaction); a folder name and the gist description derive from it. */
  title: string;
  /** The gist description as it is sent. */
  description: string;
  titleRedactions: number;
  files: PublishScannedFile[];
  totalBytes: number;
  redactions: number;
  problems: string[];
}

function decodeBase64(value: string): Uint8Array {
  if (typeof atob === "function") {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  return new Uint8Array(Buffer.from(value, "base64"));
}

export function isSafePublishPath(path: string): boolean {
  if (typeof path !== "string" || !path || path.length > 512) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function publishDescription(title: string): string {
  return `${title} (published from Orvlet)`;
}

/**
 * Decodes, checks limits and redacts file contents and the title. File names are never rewritten:
 * a name with a secret-like value or a home folder path is refused. Pure; the Host runs it again
 * on what it receives.
 */
export function scanPublishFiles(
  files: readonly PublishFileInput[],
  kind: "gist" | "folder",
  rawTitle = "",
): PublishScan {
  const problems: string[] = [];
  // Redact before cutting to length, so a secret that straddles the cut is still recognized.
  const fullTitleScan = redactSecretTextWithCount(rawTitle.replace(/\s+/g, " ").trim());
  const titleScan = { ...fullTitleScan, text: fullTitleScan.text.slice(0, 200) || "Orvlet publication" };
  if (files.length === 0) problems.push("There is nothing to publish.");
  if (files.length > PUBLISH_MAX_FILES) problems.push(`At most ${PUBLISH_MAX_FILES} files can be published at once.`);
  const seen = new Set<string>();
  const scanned: PublishScannedFile[] = [];
  let totalBytes = 0;
  let redactions = 0;
  for (const file of files.slice(0, PUBLISH_MAX_FILES)) {
    if (!isSafePublishPath(file.path) || seen.has(file.path)) {
      problems.push(`The file name ${JSON.stringify(redactSecretText(file.path))} cannot be published.`);
      continue;
    }
    if (redactSecretText(file.path) !== file.path) {
      problems.push(
        `The file name ${JSON.stringify(redactSecretText(file.path))} contains a secret-like value or a home folder path; rename it first.`,
      );
      continue;
    }
    seen.add(file.path);
    const data = decodeBase64(file.dataBase64);
    totalBytes += data.byteLength;
    let text: string | null = null;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      text = null;
    }
    if (text === null || text.includes("\0")) {
      scanned.push({ path: file.path, bytes: data.byteLength, binary: true, redactions: 0 });
      if (kind === "gist") problems.push(`${file.path} is not text; publish to a folder instead.`);
      continue;
    }
    const redacted = redactSecretTextWithCount(text);
    redactions += redacted.redactions;
    scanned.push({ path: file.path, bytes: data.byteLength, binary: false, redactions: redacted.redactions, text: redacted.text });
    if (kind === "gist") {
      if (file.path.includes("/")) problems.push(`${file.path} is in a folder; gists have no folders. Publish to a folder instead.`);
      if (data.byteLength > PUBLISH_GIST_MAX_FILE_BYTES) problems.push(`${file.path} is larger than 1 MiB, the limit for a gist file.`);
    }
  }
  if (totalBytes > PUBLISH_MAX_TOTAL_BYTES) problems.push("A publication can be at most 10 MiB.");
  return {
    title: titleScan.text,
    description: publishDescription(titleScan.text),
    titleRedactions: titleScan.redactions,
    files: scanned,
    totalBytes,
    redactions: redactions + titleScan.redactions,
    problems,
  };
}

/** A short name for a folder: letters, digits and dashes. */
export function publishSlug(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug || "publication";
}

/** Only https (or http for loopback) base URLs; the result always ends without a slash. */
export function normalizePublishBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("The base URL is not a valid URL.");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("The base URL must use https.");
  }
  if (url.username || url.password || url.search || url.hash) throw new Error("The base URL cannot contain credentials, a query or a fragment.");
  return url.href.replace(/\/+$/, "");
}

export function isValidGitHubHost(host: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(host);
}
