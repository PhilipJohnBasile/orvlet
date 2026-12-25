// Link preview cards (specs/link-previews.md): the setting, the URL policy Main enforces, the
// result the renderer shows, and the URL extraction for a message. Pure.
import { z } from "zod";

export const LINK_PREVIEW_MODES = ["off", "allowedDomains", "all"] as const;
export const linkPreviewModeSchema = z.enum(LINK_PREVIEW_MODES);
export type LinkPreviewMode = z.infer<typeof linkPreviewModeSchema>;

export const LINK_PREVIEW_MAX_DOMAINS = 200;
export const LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 3;
export const LINK_PREVIEW_MAX_TITLE_CHARS = 200;
export const LINK_PREVIEW_MAX_DESCRIPTION_CHARS = 300;

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/u;

/** Lower-cases and strips a leading `*.` or `.`; null when it is not a plain host name. */
export function normalizeLinkPreviewDomain(raw: string): string | null {
  const value = raw.trim().toLowerCase().replace(/^\*\./u, "").replace(/^\./u, "").replace(/\.$/u, "");
  if (!value || value.length > 253) return null;
  const labels = value.split(".");
  if (labels.length < 2 && value !== "localhost") return null;
  return labels.every((label) => HOST_LABEL.test(label)) ? value : null;
}

export const linkPreviewDomainListSchema = z
  .array(z.string().trim().min(1).max(253))
  .max(LINK_PREVIEW_MAX_DOMAINS)
  .transform((domains) => [
    ...new Set(domains.map(normalizeLinkPreviewDomain).filter((domain): domain is string => domain !== null)),
  ]);

export interface LinkPreviewPolicy {
  mode: LinkPreviewMode;
  allowedDomains: readonly string[];
}

export const DEFAULT_LINK_PREVIEW_POLICY: LinkPreviewPolicy = { mode: "off", allowedDomains: [] };

/** True when `host` is one of the domains or a subdomain of one. */
export function hostMatchesLinkPreviewDomains(host: string, domains: readonly string[]): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/u, "");
  return domains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

export type LinkPreviewUrlCheck = { ok: true; url: URL } | { ok: false; reason: "off" | "invalid" | "notAllowed" };

/** Whether the policy lets Orvlet fetch this URL (checked again for every redirect and image). */
export function checkLinkPreviewUrl(raw: string, policy: LinkPreviewPolicy): LinkPreviewUrlCheck {
  if (policy.mode === "off") return { ok: false, reason: "off" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "invalid" };
  if (url.username || url.password || !url.hostname) return { ok: false, reason: "invalid" };
  if (raw.length > 2048) return { ok: false, reason: "invalid" };
  if (policy.mode === "allowedDomains") {
    const host = url.hostname.replace(/^\[(.*)\]$/u, "$1");
    if (!hostMatchesLinkPreviewDomains(host, policy.allowedDomains)) return { ok: false, reason: "notAllowed" };
  }
  return { ok: true, url };
}

export interface LinkPreviewCard {
  url: string;
  /** The final page URL after redirects. */
  finalUrl: string;
  host: string;
  title?: string;
  description?: string;
  siteName?: string;
  /** A `data:image/...;base64,` URL; the renderer never contacts the site. */
  image?: string;
}

export type LinkPreviewFailure =
  | "off"
  | "invalid"
  | "notAllowed"
  | "blockedAddress"
  | "timeout"
  | "tooLarge"
  | "notHtml"
  | "httpError"
  | "tooManyRedirects"
  | "network"
  | "empty";

export type LinkPreviewResult = { ok: true; card: LinkPreviewCard } | { ok: false; reason: LinkPreviewFailure };

const TRAILING_PUNCTUATION = /[.,;:!?*_~]+$/u;

/** Removes fenced code blocks and inline code spans so URLs in code get no card. */
function stripCode(markdown: string): string {
  return markdown.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)/gu, "\n").replace(/`[^`\n]*`/gu, " ");
}

/**
 * The first distinct http(s) URLs of a message's Markdown (links and bare URLs, outside code), in
 * order, at most `limit`. Pure.
 */
export function extractLinkPreviewUrls(markdown: string, limit = LINK_PREVIEW_MAX_URLS_PER_MESSAGE): string[] {
  const text = stripCode(markdown);
  const found: string[] = [];
  const seen = new Set<string>();
  // One pass: a Markdown link target `](url)` or a bare URL, in the order they appear.
  const pattern = /\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)|https?:\/\/[^\s<>"'`()[\]{}]+/giu;
  for (const match of text.matchAll(pattern)) {
    const raw = (match[1] ?? match[0]).replace(TRAILING_PUNCTUATION, "");
    let normalized: string;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      url.hash = "";
      normalized = url.toString();
    } catch {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    found.push(normalized);
    if (found.length >= limit) break;
  }
  return found;
}
