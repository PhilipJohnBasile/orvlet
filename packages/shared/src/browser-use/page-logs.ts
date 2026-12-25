import { z } from "zod";

/**
 * Console and network logs a browser tab records for the agent (specs/browser-use.md,
 * "Console and network logs"). These schemas are the single runtime source for the command
 * options and result payloads; the recorders live with each backend.
 */

/** Minimum severity filter; `debug` returns everything, `info` (the default) hides debug output. */
export const BROWSER_CONSOLE_LEVELS = ["debug", "info", "warning", "error"] as const;
export const browserConsoleLevelSchema = z.enum(BROWSER_CONSOLE_LEVELS);
export type BrowserConsoleLevel = z.infer<typeof browserConsoleLevelSchema>;

export const BROWSER_PAGE_LOG_DEFAULT_LIMIT = 100;
export const BROWSER_PAGE_LOG_MAX_LIMIT = 500;
/** Entries each tab keeps, per kind; the oldest are dropped first. */
export const BROWSER_PAGE_LOG_CAPACITY = 500;
/** Retained response bodies are capped per body (characters) and per tab (bytes). */
export const BROWSER_RESPONSE_BODY_MAX_CHARS = 64 * 1024;
export const BROWSER_RESPONSE_BODY_TAB_BUDGET_BYTES = 4 * 1024 * 1024;
export const BROWSER_REDACTED_VALUE = "[redacted]";

const limitSchema = z.number().int().positive().max(BROWSER_PAGE_LOG_MAX_LIMIT);
const sinceSchema = z.number().finite().nonnegative();

export const browserConsoleMessagesOptionsSchema = z
  .object({
    since: sinceSchema.optional(),
    level: browserConsoleLevelSchema.optional(),
    limit: limitSchema.optional(),
  })
  .strict();
export type BrowserConsoleMessagesOptions = z.infer<typeof browserConsoleMessagesOptionsSchema>;

export const browserNetworkRequestsOptionsSchema = z
  .object({
    since: sinceSchema.optional(),
    urlPattern: z.string().min(1).max(2048).optional(),
    failedOnly: z.boolean().optional(),
    limit: limitSchema.optional(),
  })
  .strict();
export type BrowserNetworkRequestsOptions = z.infer<typeof browserNetworkRequestsOptionsSchema>;

export const browserConsoleMessageSchema = z
  .object({
    id: z.number().int().nonnegative(),
    timestamp: z.number().nonnegative(),
    level: browserConsoleLevelSchema,
    text: z.string(),
    url: z.string().optional(),
    lineNumber: z.number().int().optional(),
  })
  .strict();
export type BrowserConsoleMessage = z.infer<typeof browserConsoleMessageSchema>;

export const browserNetworkRequestSchema = z
  .object({
    requestId: z.string().min(1),
    url: z.string(),
    method: z.string(),
    resourceType: z.string(),
    timestamp: z.number().nonnegative(),
    status: z.number().int().optional(),
    statusText: z.string().optional(),
    mimeType: z.string().optional(),
    failed: z.boolean(),
    errorText: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
    requestHeaders: z.record(z.string(), z.string()).optional(),
    responseHeaders: z.record(z.string(), z.string()).optional(),
    bodyAvailable: z.boolean(),
  })
  .strict();
export type BrowserNetworkRequest = z.infer<typeof browserNetworkRequestSchema>;

export const browserResponseBodySchema = z
  .object({
    requestId: z.string().min(1),
    url: z.string(),
    mimeType: z.string(),
    body: z.string(),
    truncated: z.boolean(),
    /** Length of the full text body in characters, before truncation. */
    size: z.number().int().nonnegative(),
  })
  .strict();
export type BrowserResponseBody = z.infer<typeof browserResponseBodySchema>;

const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

/** Copies headers, replacing credential-bearing values; header names keep their case. */
export function redactBrowserHeaders(
  headers: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    result[name] = SENSITIVE_HEADERS.has(name.toLowerCase())
      ? BROWSER_REDACTED_VALUE
      : String(value);
  }
  return result;
}

/** Removes a user name and password embedded in a URL; other text is returned unchanged. */
export function stripBrowserUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return url;
  }
}

/** Case-insensitive substring match; a pattern containing `*` is a glob over the whole URL. */
export function matchesBrowserUrlPattern(url: string, pattern: string | undefined): boolean {
  if (!pattern) return true;
  const target = url.toLowerCase();
  const needle = pattern.toLowerCase();
  if (!needle.includes("*")) return target.includes(needle);
  const source = needle
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "u").test(target);
}

const TEXT_MIME_PATTERN =
  /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql)\b|image\/svg\+xml\b)/iu;

/** True for MIME types whose bodies are text the agent may read. */
export function isTextualMimeType(mimeType: string | undefined): boolean {
  return typeof mimeType === "string" && TEXT_MIME_PATTERN.test(mimeType.trim());
}

const LEVEL_RANK: Record<BrowserConsoleLevel, number> = {
  debug: 0,
  info: 1,
  warning: 2,
  error: 3,
};

export function browserConsoleLevelAtLeast(
  level: BrowserConsoleLevel,
  minimum: BrowserConsoleLevel,
): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[minimum];
}
