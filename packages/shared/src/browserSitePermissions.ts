/**
 * Built-in browser site permissions and download history (specs/browser-use.md, "Site permissions
 * and downloads"). Pure types and helpers shared by settings, Main and the renderer.
 */

export const BROWSER_SITE_PERMISSIONS = [
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
  "pointerLock",
  "keyboardLock",
  "media",
  "geolocation",
] as const;
export type BrowserSitePermission = (typeof BROWSER_SITE_PERMISSIONS)[number];
export type BrowserSitePermissionSetting = "allow" | "block";
export type BrowserSitePermissions = Record<string, Partial<Record<BrowserSitePermission, BrowserSitePermissionSetting>>>;

export const MAX_BROWSER_PERMISSION_SITES = 200;

export function isBrowserSitePermission(value: string): value is BrowserSitePermission {
  return (BROWSER_SITE_PERMISSIONS as readonly string[]).includes(value);
}

/** The site key of a URL or origin: its http(s) origin, or null. */
export function browserSiteOrigin(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** Sets or clears (setting null) one permission of one site; drops sites left without settings. */
export function updateBrowserSitePermission(
  current: BrowserSitePermissions | undefined,
  origin: string,
  permission: BrowserSitePermission,
  setting: BrowserSitePermissionSetting | null,
): BrowserSitePermissions {
  const next: BrowserSitePermissions = {};
  for (const [site, entries] of Object.entries(current ?? {})) next[site] = { ...entries };
  const site = { ...next[origin] };
  if (setting) site[permission] = setting;
  else delete site[permission];
  if (Object.keys(site).length > 0) next[origin] = site;
  else delete next[origin];
  return next;
}

// ── Download history ──

export type BrowserDownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

export interface BrowserDownloadEntry {
  id: string;
  /** The download URL without user name, password or fragment. */
  url: string;
  fileName: string;
  savePath: string | null;
  mimeType: string;
  totalBytes: number;
  receivedBytes: number;
  state: BrowserDownloadState;
  startedAt: number;
  endedAt: number | null;
  /** The download started in an agent tab (a per-task profile). */
  fromAgentTab: boolean;
}

export const MAX_BROWSER_DOWNLOAD_ENTRIES = 200;

const SECRET_QUERY_PARAMETERS = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "sig",
  "signature",
  "key",
  "apikey",
  "api_key",
  "auth",
  "authorization",
  "code",
  "password",
  "passwd",
  "secret",
  "session",
  "sessionid",
  "credential",
  "credentials",
  "se",
  "sp",
  "sv",
  "sr",
  "skoid",
  "sktid",
  "jwt",
  "auth_token",
  "access-token",
  "rlkey",
  "pwd",
  "pass",
  "api-key",
  "x-api-key",
  "access_key",
  "sid",
  "phpsessid",
  "hmac",
  "ticket",
  "otp",
]);
/** A path segment shaped like a JWT (header.payload.signature, base64url). */
const JWT_SEGMENT = /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/u;
const SECRET_QUERY_PARTS = ["token", "secret", "password", "signature", "credential"];

export function isSecretQueryParameter(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    SECRET_QUERY_PARAMETERS.has(lower) ||
    lower.startsWith("x-amz-") ||
    lower.startsWith("x-goog-") ||
    SECRET_QUERY_PARTS.some((part) => lower.includes(part))
  );
}

/** Percent-decodes a URL part (with `+` as a space in query values); the raw text when it is malformed. */
function decodePart(raw: string, plusIsSpace: boolean): string {
  const text = plusIsSpace ? raw.replace(/\+/gu, " ") : raw;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A key as checked: decoded, control and format characters (NUL, zero-width space) removed, case kept. */
export function cleanUrlKey(raw: string): string {
  return decodePart(raw, true).replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
}

/** The words of a key or label, split at camelCase, digits and punctuation, lower case. */
export function urlKeyWords(key: string): string[] {
  return key
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(/([A-Za-z])(\d)/gu, "$1 $2")
    .replace(/(\d)([A-Za-z])/gu, "$1 $2")
    .split(/[^A-Za-z0-9]+/u)
    .map((word) => word.toLowerCase())
    .filter((word) => word !== "" && !/^\d+$/u.test(word));
}

/** A card-number shape: 13 to 19 digits, optionally grouped with spaces or dashes. */
const CARD_NUMBER = /^(?:\d[ -]?){12,18}\d$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function entropyBitsPerChar(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / text.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

/**
 * Whether a URL part looks like a single-use token (specs/routines.md): a card-number shape, a JWT,
 * or at least 16 characters mixing letters and digits with high entropy. Canonical UUIDs are not
 * tokens here: apps use them as record ids.
 */
export function looksLikeSingleUseToken(raw: string): boolean {
  const text = decodePart(raw, true).trim();
  if (CARD_NUMBER.test(text) || JWT_SEGMENT.test(text)) return true;
  if (UUID.test(text)) return false;
  if (text.length < 16 || !/[a-z]/iu.test(text) || !/\d/u.test(text)) return false;
  // Hex digests and ids of 24 or more characters.
  if (/^[0-9a-f]{24,}$/iu.test(text)) return true;
  if (entropyBitsPerChar(text) < 3.5) return false;
  // Words (`Report`, `release`, `ASSET`) and digit groups (`2026`) mark a name, not a random token.
  const structured = [...text.matchAll(/[A-Z]?[a-z]{3,}|[A-Z]{3,}|\d{2,}/gu)].reduce((sum, match) => sum + match[0].length, 0);
  return structured / text.length < 0.5;
}

/** Path segments that start a single-use link: everything after them is redacted. */
const SINGLE_USE_LINK = /^(?:reset|reset-password|password-reset|magic|magic-link|verify|verification|invite|invitation|confirm|confirmation|activate|activation|unsubscribe)$/iu;
/** A last path segment that is a file name: a name with a short extension. */
const FILE_NAME = /^[^/]+\.[A-Za-z0-9]{1,8}$/u;

export type UrlPartKind = "value" | "segment" | "host" | "port";

export interface UrlRedactionRules {
  /** Extra keys (cleaned, case kept) whose values are secret; also applied to path segments and host labels. */
  secretKey?: (key: string) => boolean;
  /** Extra check of a decoded part: a parameter value, a path segment, a host label or the port. */
  secretValue?: (value: string, kind: UrlPartKind) => boolean;
}

const REDACTED = "[redacted]";

/** Whether a parameter value (or a bare part) is secret, including a nested URL or parameter list. */
function valueIsSecret(raw: string, rules: UrlRedactionRules, depth: number): boolean {
  const decoded = decodePart(raw, true);
  if (looksLikeSingleUseToken(decoded) || rules.secretValue?.(decoded, "value")) return true;
  if (depth < 3 && decoded.includes("=")) {
    const query = decoded.indexOf("?");
    const params = query >= 0 ? decoded.slice(query + 1) : decoded;
    if (redactParameterText(params.replace(/#/gu, "&"), rules, false, depth + 1).redacted) return true;
  }
  return false;
}

function keyIsSecret(raw: string, rules: UrlRedactionRules): boolean {
  const key = cleanUrlKey(raw);
  return isSecretQueryParameter(key.toLowerCase()) || rules.secretKey?.(key) === true;
}

/** `key=value` parts separated by `&` or `;`, with secret values replaced; other text kept as written. */
function redactParameterText(text: string, rules: UrlRedactionRules, everything: boolean, depth = 0): { text: string; redacted: boolean } {
  let redacted = false;
  const parts = text.split(/([&;])/u).map((part) => {
    if (part === "&" || part === ";" || part === "" || part === REDACTED) return part;
    const equals = part.indexOf("=");
    if (equals < 0) {
      // A bare part (`?4821`, `#pin:4821`): judged whole, as a key and as a value.
      if (everything || keyIsSecret(part, rules) || valueIsSecret(part, rules, depth)) {
        redacted = true;
        return REDACTED;
      }
      return part;
    }
    const value = part.slice(equals + 1);
    if (value === "" || value === REDACTED) return part;
    if (everything || keyIsSecret(part.slice(0, equals), rules) || valueIsSecret(value, rules, depth)) {
      redacted = true;
      return `${part.slice(0, equals)}=${REDACTED}`;
    }
    return part;
  });
  return { text: parts.join(""), redacted };
}

/** The path with token-like segments redacted; `singleUse` when a single-use link segment was seen. */
function redactPath(pathname: string, rules: UrlRedactionRules): { path: string; redacted: boolean; singleUse: boolean } {
  let redacted = false;
  let singleUse = false;
  let afterCredential = false;
  const segments = pathname.split("/");
  const last = segments.length - 1;
  const path = segments
    .map((segment, index) => {
      if (segment === "" || segment === REDACTED) return segment;
      if (singleUse || afterCredential) {
        afterCredential = false;
        redacted = true;
        return REDACTED;
      }
      const [name = "", ...params] = segment.split(";");
      const decoded = decodePart(name, false);
      if (SINGLE_USE_LINK.test(decoded)) singleUse = true;
      // `/otp/…`, `/password/…`, `/token/…`: the next segment is the value.
      if (rules.secretKey?.(cleanUrlKey(name))) afterCredential = true;
      // A file name keeps its name unless one of its parts is token-shaped.
      const fileName = index === last && FILE_NAME.test(decoded);
      const secret = fileName
        ? decoded.split(/[-_.]/u).some((part) => looksLikeSingleUseToken(part)) || rules.secretValue?.(decoded, "segment") === true
        : looksLikeSingleUseToken(decoded) ||
          rules.secretValue?.(decoded, "segment") === true ||
          (decoded.includes("=") && redactParameterText(decoded.replace(/^[?#]/u, ""), rules, false, 1).redacted);
      if (secret) {
        redacted = true;
        return REDACTED;
      }
      const kept = params.map((param) => {
        const equals = param.indexOf("=");
        if (equals < 0) return param;
        const key = cleanUrlKey(param.slice(0, equals)).toLowerCase();
        if (key === "jsessionid" || keyIsSecret(param.slice(0, equals), rules) || valueIsSecret(param.slice(equals + 1), rules, 0)) {
          redacted = true;
          return `${param.slice(0, equals)}=${REDACTED}`;
        }
        return param;
      });
      return [name, ...kept].join(";");
    })
    .join("/");
  return { path, redacted, singleUse };
}

/** A fragment: a route (`#/orders?…`) has only its parameters checked; anything else is parameters. */
function redactFragment(hash: string, rules: UrlRedactionRules, everything: boolean): { hash: string; redacted: boolean } {
  if (hash.length <= 1) return { hash, redacted: false };
  const fragment = hash.slice(1);
  if (fragment.startsWith("/")) {
    const query = fragment.indexOf("?");
    if (query < 0) return { hash, redacted: false };
    const result = redactParameterText(fragment.slice(query + 1), rules, everything);
    return { hash: `#${fragment.slice(0, query + 1)}${result.text}`, redacted: result.redacted };
  }
  const result = redactParameterText(fragment, rules, everything);
  return { hash: `#${result.text}`, redacted: result.redacted };
}

/**
 * Removes credentials, the fragment, secret query values (`&`- or `;`-separated, keys decoded with
 * control characters removed, values decoded with `+` as a space), `;jsessionid=` path parameters
 * and token-shaped path segments (a file name keeps its name) from a URL for the history; a `data:`
 * URL keeps only its scheme; a `blob:` URL keeps its origin with the same path checks
 * (`redactBlobUrl`); non-URLs and refused `blob:` forms become "".
 */
export function redactDownloadUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "data:") return "data:[redacted]";
    if (url.protocol === "blob:") return redactBlobUrl(url.pathname);
    const path = redactPath(url.pathname, {});
    const query = url.search.length > 1 ? `?${redactParameterText(url.search.slice(1), {}, false).text}` : url.search;
    return `${url.protocol}//${url.host}${path.path}${query}`;
  } catch {
    return "";
  }
}

/**
 * A `blob:` URL's inner part: `null/<id>` (an opaque origin) and `file:` keep their form, an http(s)
 * origin keeps its origin; user name, password and fragment go, and the path gets the token checks.
 * A nested `blob:` or an unreadable inner URL is refused ("").
 */
function redactBlobUrl(inner: string): string {
  if (inner.startsWith("null/")) return `blob:null${redactPath(inner.slice(4), {}).path}`;
  let url: URL;
  try {
    url = new URL(inner);
  } catch {
    return "";
  }
  if (url.protocol === "file:") return `blob:file://${url.host}${redactPath(url.pathname, {}).path}`;
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  return `blob:${url.origin}${redactPath(url.pathname, {}).path}`;
}

/** The host and port as written in the raw URL (before the parser lowercases them). */
function rawAuthority(value: string): { labels: string[]; port: string } {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]*)/iu.exec(value);
  const authority = match?.[1] ?? "";
  if (authority.startsWith("[")) return { labels: [], port: /\]:(\d+)$/u.exec(authority)?.[1] ?? "" };
  const colon = authority.lastIndexOf(":");
  const host = colon >= 0 ? authority.slice(0, colon) : authority;
  return { labels: host.split("."), port: colon >= 0 ? authority.slice(colon + 1) : "" };
}

/**
 * A URL a recorded browser step navigates to, made safe to save in a routine (specs/routines.md):
 * `http(s)` URLs and same-site paths starting with a single `/`; user name and password removed;
 * secret host labels, query and fragment values, path parameters, token-shaped segments, the
 * segment after a credential-word segment and everything after a single-use link segment replaced
 * by `[redacted]`. Null for anything else.
 */
export function sanitizeNavigationUrl(raw: string, rules: UrlRedactionRules = {}): { url: string; redacted: boolean } | null {
  const value = raw.trim();
  const relative = value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\");
  let url: URL;
  try {
    url = new URL(value, relative ? "http://relative.invalid" : undefined);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (relative && url.host !== "relative.invalid") return null;
  // A user name or password in the URL is removed, and the step needs the user.
  let redacted = url.username !== "" || url.password !== "";
  let host = url.host;
  if (!relative) {
    const authority = rawAuthority(value);
    const secretLabel = authority.labels.map(
      (label) => label !== "" && (looksLikeSingleUseToken(label) || rules.secretKey?.(cleanUrlKey(label)) === true || rules.secretValue?.(label, "host") === true),
    );
    const secretPort = authority.port !== "" && rules.secretValue?.(authority.port, "port") === true;
    if (secretLabel.some(Boolean) || secretPort) {
      redacted = true;
      const labels = url.hostname.split(".").map((label, index) => (secretLabel[index] ? REDACTED : label));
      host = `${labels.join(".")}${url.port && !secretPort ? `:${url.port}` : secretPort ? `:${REDACTED}` : ""}`;
    }
  }
  const path = redactPath(url.pathname, rules);
  redacted ||= path.redacted;
  let search = url.search;
  if (search.length > 1) {
    const result = redactParameterText(search.slice(1), rules, path.singleUse);
    search = `?${result.text}`;
    redacted ||= result.redacted;
  }
  const fragment = redactFragment(url.hash, rules, path.singleUse);
  redacted ||= fragment.redacted;
  const origin = relative ? "" : `${url.protocol}//${host}`;
  return { url: `${origin}${path.path}${search}${fragment.hash}`, redacted };
}
