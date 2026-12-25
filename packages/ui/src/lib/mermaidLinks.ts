// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Links declared inside a Mermaid diagram (row 2554). The diagram renders in `strict` mode inside a
// sandboxed image, so its own anchors never navigate; instead the `click NODE href "url"` directives
// are read from the source, normalised to the URL that would really open, and offered below the
// diagram. Opening one always goes through a confirmation dialog that shows that real URL.

export interface MermaidLink {
  nodeId: string;
  /** Normalised destination (what `new URL` resolves, punycode host included). */
  url: string;
  tooltip: string | null;
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const MAX_LINKS = 50;
// click A href "https://x" "tip" _blank   |   click A "https://x" "tip"   (callbacks are ignored)
const CLICK_RE = /^\s*click\s+([^\s"]+)\s+(?:href\s+)?"([^"]*)"(?:\s+"([^"]*)")?(?:\s+_(?:self|blank|parent|top))?\s*;?\s*$/i;

/** Normalise a destination; null for anything that is not an http(s) or mailto URL. */
export function normalizeMermaidLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_PROTOCOLS.has(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Safe links declared with `click` directives; scripts, callbacks and other schemes are dropped. */
export function extractMermaidLinks(code: string): MermaidLink[] {
  const links: MermaidLink[] = [];
  for (const line of code.split(/\r?\n/)) {
    const match = CLICK_RE.exec(line);
    if (!match) continue;
    const url = normalizeMermaidLinkUrl(match[2] ?? "");
    if (!url) continue;
    links.push({ nodeId: match[1] ?? "", url, tooltip: match[3] ? match[3] : null });
    if (links.length >= MAX_LINKS) break;
  }
  return links;
}
