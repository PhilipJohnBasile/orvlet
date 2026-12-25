// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic ghq-style repository clone layout resolver (specs/forge-files-worktree-dx.md).
// Pure and browser-safe: validates clone roots and HTTPS/SSH/SCP Git URLs, refusing any
// path-traversal segment, option-looking segment, or escape outside the clone root.
import { hasForbiddenUrlCharacter, validateCloneUrl } from "./repositoryTools.js";

export type CloneLayout = "flat" | "ghq";

export type GhqClonePathResult =
  | {
      ok: true;
      /** Full normalized destination path `<cloneRoot>/<host>/<owner>[/<subgroup>...]/<repo>`. */
      destination: string;
      /** Relative path beneath `cloneRoot`: `<host>/<owner>[/<subgroup>...]/<repo>`. */
      relativePath: string;
      /** Normalized lowercase host without port. */
      host: string;
      /** Validated owner/subgroup/repo path segments with trailing `.git` stripped. */
      segments: string[];
    }
  | { ok: false; reason: string };

const SAFE_HOST_SEGMENT = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u;
const SCP_LIKE = /^(?:([^@/:]+)@)?([^@/:]+):(.+)$/u;

function fail(reason: string): GhqClonePathResult {
  return { ok: false, reason };
}

function normalizeCloneRoot(cloneRoot: string): { ok: true; root: string } | { ok: false; reason: string } {
  const trimmed = cloneRoot.trim();
  if (!trimmed) return { ok: false, reason: "Choose a clone root folder." };
  if (trimmed.startsWith("-")) return { ok: false, reason: "The clone root cannot start with “-”." };
  if ([...trimmed].some((char) => (char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f" || char === "\\")) {
    return { ok: false, reason: "The clone root contains control characters or a backslash." };
  }
  if (!trimmed.startsWith("/")) return { ok: false, reason: "The clone root must be an absolute path." };
  const rawSegments = trimmed.split("/").filter((segment) => segment.length > 0);
  if (rawSegments.some((segment) => segment === "." || segment === "..")) {
    return { ok: false, reason: "The clone root cannot contain '.' or '..' segments." };
  }
  return { ok: true, root: rawSegments.length === 0 ? "/" : `/${rawSegments.join("/")}` };
}

function extractRawHostAndPath(url: string): { host: string; rawPath: string } | null {
  const schemeMatch = SCHEME_PREFIX.exec(url);
  if (schemeMatch) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const afterScheme = url.slice(schemeMatch[0].length);
    const slashIndex = afterScheme.indexOf("/");
    if (slashIndex < 0) return null;
    const rawPathWithQuery = afterScheme.slice(slashIndex + 1);
    const rawPath = rawPathWithQuery.split(/[?#]/u, 1)[0] ?? "";
    const host = parsed.hostname.toLowerCase();
    return { host, rawPath };
  }
  const scpMatch = SCP_LIKE.exec(url);
  if (!scpMatch) return null;
  const host = (scpMatch[2] ?? "").toLowerCase();
  const rawPath = scpMatch[3] ?? "";
  return { host, rawPath };
}

function validateGhqSegments(rawPath: string): { ok: true; segments: string[] } | { ok: false; reason: string } {
  if (!rawPath || rawPath.startsWith("/") || rawPath.includes("\\")) {
    return { ok: false, reason: "The repository URL path is not valid for ghq layout." };
  }
  const rawParts = rawPath.replace(/\/+$/u, "").split("/");
  if (rawParts.length < 2) {
    return { ok: false, reason: "ghq layout requires at least an owner and repository name in the URL." };
  }
  const segments: string[] = [];
  for (let index = 0; index < rawParts.length; index += 1) {
    const raw = rawParts[index]!;
    if (!raw || raw === "." || raw === "..") {
      return { ok: false, reason: "The repository URL contains an empty or traversal path segment." };
    }
    if (/%2f|%5c/iu.test(raw)) {
      return { ok: false, reason: "The repository URL contains an encoded path separator." };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { ok: false, reason: "The repository URL contains an invalid percent-encoding." };
    }
    if (decoded.includes("/") || decoded.includes("\\") || hasForbiddenUrlCharacter(decoded)) {
      return { ok: false, reason: "The repository URL contains an unsafe path segment." };
    }
    const cleaned = index === rawParts.length - 1 ? decoded.replace(/\.git$/iu, "") : decoded;
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("-")) {
      return { ok: false, reason: "The repository URL contains a traversal or option-like path segment." };
    }
    if (!SAFE_PATH_SEGMENT.test(cleaned)) {
      return { ok: false, reason: `The repository URL segment “${cleaned}” contains unsupported characters.` };
    }
    segments.push(cleaned);
  }
  return { ok: true, segments };
}

/**
 * Resolves a deterministic `ghq`-style destination `<cloneRoot>/<host>/<owner>[/<subgroup>...]/<repo>`
 * for HTTPS, `ssh://` (with optional port), and SCP-style `user@host:owner/repo.git` URLs.
 * Refuses path traversal, option-like segments, non-absolute roots, and unsafe characters.
 */
export function resolveGhqClonePath(cloneRoot: string, url: string): GhqClonePathResult {
  const rootCheck = normalizeCloneRoot(cloneRoot);
  if (!rootCheck.ok) return fail(rootCheck.reason);

  const trimmedUrl = url.trim();
  const validation = validateCloneUrl(trimmedUrl);
  if (!validation.ok) return fail(validation.reason);

  const extracted = extractRawHostAndPath(validation.url);
  if (!extracted) return fail("The repository URL could not be parsed for ghq layout.");

  const { host, rawPath } = extracted;
  if (!host || host === "." || host === ".." || host.includes("..") || !SAFE_HOST_SEGMENT.test(host)) {
    return fail("The repository host is not safe for ghq layout.");
  }

  const parsedSegments = validateGhqSegments(rawPath);
  if (!parsedSegments.ok) return fail(parsedSegments.reason);

  const relativePath = [host, ...parsedSegments.segments].join("/");
  const destination = rootCheck.root === "/" ? `/${relativePath}` : `${rootCheck.root}/${relativePath}`;
  if (rootCheck.root !== "/" && !destination.startsWith(`${rootCheck.root}/`)) {
    return fail("The resolved ghq path escapes the clone root.");
  }
  return {
    ok: true,
    destination,
    relativePath,
    host,
    segments: parsedSegments.segments,
  };
}
