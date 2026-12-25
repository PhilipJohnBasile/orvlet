import { posix } from "node:path";
import {
  ARTIFACT_LIMITS,
  isAllowedCdnCandidateUrl,
  isSafeArtifactRelativePath,
  type ArtifactCdnCandidate,
  type ArtifactKind,
} from "@orvlet/shared/artifacts";

/**
 * Relative files an HTML or Markdown artifact references. Pure text scanning: the store still checks
 * every candidate with realpath containment before reading it.
 */
const HTML_ATTRIBUTE_PATTERN = /\b(?:src|href|poster|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const HTML_SRCSET_PATTERN = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const MARKDOWN_LINK_PATTERN = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^)]*["'])?\s*\)/g;
const CSS_URL_PATTERN = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi;

export function extractRelativeReferences(kind: ArtifactKind, text: string): string[] {
  const raw: string[] = [];
  const collect = (pattern: RegExp) => {
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? match[2] ?? match[3];
      if (value) raw.push(value);
    }
  };
  if (kind === "html" || kind === "svg") {
    collect(HTML_ATTRIBUTE_PATTERN);
    collect(CSS_URL_PATTERN);
    for (const match of text.matchAll(HTML_SRCSET_PATTERN)) {
      const value = match[1] ?? match[2] ?? "";
      for (const candidate of value.split(",")) {
        const url = candidate.trim().split(/\s+/)[0];
        if (url) raw.push(url);
      }
    }
  } else if (kind === "markdown") {
    collect(MARKDOWN_LINK_PATTERN);
    collect(HTML_ATTRIBUTE_PATTERN);
  }
  const result = new Set<string>();
  for (const value of raw) {
    const normalized = normalizeRelativeReference(value);
    if (normalized) result.add(normalized);
    if (result.size >= ARTIFACT_LIMITS.maxAssets * 2) break;
  }
  return [...result];
}

/** `./img/a.png?x#y` → `img/a.png`; null for URLs, absolute paths, escapes and fragments. */
export function normalizeRelativeReference(value: string): string | null {
  const trimmed = value.trim().replaceAll("&amp;", "&");
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("/")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  const withoutSuffix = trimmed.split(/[?#]/)[0] ?? "";
  if (!withoutSuffix) return null;
  let decoded: string;
  try {
    decoded = decodeURI(withoutSuffix);
  } catch {
    return null;
  }
  if (decoded.includes("\\")) return null;
  const normalized = posix.normalize(decoded);
  if (normalized === "." || normalized.startsWith("../") || normalized === "..") return null;
  return isSafeArtifactRelativePath(normalized) ? normalized : null;
}

const SCRIPT_TAG_PATTERN = /<script\b[^>]*>/gi;
const LINK_TAG_PATTERN = /<link\b[^>]*>/gi;

function readAttribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

/** `https` scripts and stylesheets that carry Subresource Integrity; anything else is never offered. */
export function extractCdnCandidates(html: string): ArtifactCdnCandidate[] {
  const candidates = new Map<string, ArtifactCdnCandidate>();
  const add = (tag: string, kind: ArtifactCdnCandidate["kind"], attribute: string) => {
    const url = readAttribute(tag, attribute)?.trim();
    const integrity = readAttribute(tag, "integrity")?.trim();
    if (!url || !integrity || !/^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(integrity)) return;
    if (!isAllowedCdnCandidateUrl(url) || candidates.has(url)) return;
    candidates.set(url, { url, host: new URL(url).hostname, integrity, kind });
  };
  for (const match of html.matchAll(SCRIPT_TAG_PATTERN)) add(match[0], "script", "src");
  for (const match of html.matchAll(LINK_TAG_PATTERN)) {
    const rel = readAttribute(match[0], "rel")?.toLowerCase() ?? "";
    if (rel.split(/\s+/).includes("stylesheet")) add(match[0], "stylesheet", "href");
  }
  return [...candidates.values()].slice(0, ARTIFACT_LIMITS.maxApprovedCdnUrls);
}
