// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Text helpers for source-verified citations (specs/filing-cited-research.md,
// specs/legal-matter-research.md): folding for verbatim-quote checks, HTML to text, and a small
// BM25 ranking over passages. Pure functions.

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’",
  lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", sect: "§", para: "¶", reg: "®", copy: "©", trade: "™",
  bull: "•", middot: "·", shy: "",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const BLOCK = /<\/?(p|div|br|tr|li|h[1-6]|table|section|article|header|footer|ul|ol|blockquote|pre|hr)\b[^>]*>/giu;

/** HTML (including inline XBRL) to plain text with line breaks at block elements. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/gu, " ")
      .replace(/<(script|style|head|ix:header)\b[\s\S]*?<\/\1>/giu, " ")
      .replace(/<\/t[dh]>/giu, " \t")
      .replace(BLOCK, "\n")
      .replace(/<[^>]+>/gu, ""),
  )
    .replace(/[ \t  -​]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Case, whitespace, quotation-mark and dash folding used by every verbatim check. */
export function foldForQuote(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’‚‛′`]/gu, "'")
    .replace(/[“”„‟″]/gu, '"')
    .replace(/[‐-―−]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim();
}

export function quoteOccurs(haystack: string, quote: string, minLength: number): boolean {
  const needle = foldForQuote(quote).replace(/^["']|["']$/gu, "").trim();
  if (needle.length < minLength) return false;
  return foldForQuote(haystack).includes(needle);
}

const STOP = new Set(
  "a an and are as at be by for from has have in is it its of on or that the this to was were will with what which who how does did do".split(" "),
);

export function terms(text: string): string[] {
  return (foldForQuote(text).match(/[a-z0-9]+/gu) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
}

/** BM25 (k1 1.2, b 0.75) of each document against the query; returns indices by score, best first. */
export function rankByBm25(query: string, documents: readonly string[], limit: number): number[] {
  const q = [...new Set(terms(query))];
  if (q.length === 0 || documents.length === 0) return [];
  const docTerms = documents.map((d) => terms(d));
  const avg = docTerms.reduce((n, t) => n + t.length, 0) / docTerms.length || 1;
  const df = new Map<string, number>();
  for (const t of docTerms) for (const term of new Set(t)) df.set(term, (df.get(term) ?? 0) + 1);
  const scored = docTerms.map((t, index) => {
    const tf = new Map<string, number>();
    for (const term of t) tf.set(term, (tf.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of q) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (documents.length - n + 0.5) / (n + 0.5));
      score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * t.length) / avg));
    }
    return { index, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((s) => s.index);
}

/** The first JSON object in a model reply (tolerates code fences and surrounding prose). */
export function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(text);
  const body = (fenced ? fenced[1]! : text).trim();
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error("The model reply is not JSON.");
  }
}
