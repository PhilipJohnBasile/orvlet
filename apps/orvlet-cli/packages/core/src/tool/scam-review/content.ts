// ============================================================
// scam_review content readers (specs/scam-review.md, parity row 1523).
// Each source becomes one analysis text; HTML anchors keep their shown text so a
// mismatch between the shown text and the target is visible. Nothing here follows
// a link or fetches anything.
// ============================================================

import type { ParsedLink } from "./indicators.js";

export interface ScamHeaders {
  from?: string;
  replyTo?: string;
  subject?: string;
}

export interface ScamReadContent {
  /** The full text the analyzer runs over: labelled sender/header lines plus the body. */
  text: string;
  /** Links parsed from the source with their shown text (HTML anchors). */
  links: ParsedLink[];
  headers: ScamHeaders;
  truncated: boolean;
}

const MAX_BODY = 60_000;

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_match, code: string) => {
      const value = Number(code);
      return value >= 32 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
    });
}

function stripTags(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim();
}

/** HTML to text: `<a href>` keeps shown text and target, scripts and styles are dropped. */
export function textFromHtml(html: string): { text: string; links: ParsedLink[] } {
  const links: ParsedLink[] = [];
  const pieces: string[] = [];
  let offset = 0;
  const push = (text: string) => {
    pieces.push(text);
    offset += text.length;
  };
  let rest = html.replace(/<script\b[\s\S]*?<\/script>/giu, " ").replace(/<style\b[\s\S]*?<\/style>/giu, " ");
  const anchor = /<a\b[^>]*href\s*=\s*["']([^"']{1,2000})["'][^>]*>([\s\S]*?)<\/a>/giu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = anchor.exec(rest)) !== null) {
    push(htmlFragmentToText(rest.slice(cursor, match.index)));
    const shown = stripTags(match[2] ?? "");
    const target = decodeEntities(match[1]!);
    const start = offset;
    const rendered = shown ? `${shown} (${target})` : `(${target})`;
    push(rendered);
    links.push({
      ...(shown ? { shownText: shown } : {}),
      target,
      start,
      end: offset,
    });
    cursor = match.index + match[0].length;
  }
  push(htmlFragmentToText(rest.slice(cursor)));
  return { text: pieces.join(""), links };
}

function htmlFragmentToText(fragment: string): string {
  return decodeEntities(
    fragment
      .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/table)\b[^>]*>/giu, "\n")
      .replace(/<[^>]*>/gu, " "),
  ).replace(/[ \t]+\n/gu, "\n");
}

/** Minimal RFC 2047 encoded-word decoding (base64 and quoted-printable). */
function decodeEncodedWords(value: string): string {
  return value.replace(
    /=\?([A-Za-z0-9-]+)\?([BbQq])\?([^?]*)\?=/gu,
    (match, charset: string, encoding: string, payload: string) => {
      try {
        const bytes =
          encoding.toLowerCase() === "b"
            ? Buffer.from(payload, "base64")
            : Buffer.from(
                payload.replace(/_=([0-9A-F]{2})/gu, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/_/gu, " "),
                "binary",
              );
        return new TextDecoder(charset.toLowerCase() === "utf-8" ? "utf-8" : "utf-8").decode(bytes) || match;
      } catch {
        return match;
      }
    },
  );
}

function unfoldHeaders(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  let current = "";
  for (const line of raw.split(/\r?\n/u)) {
    if (/^[ \t]/u.test(line) && current) {
      current += ` ${line.trim()}`;
      continue;
    }
    if (current) {
      const colon = current.indexOf(":");
      if (colon > 0) headers.set(current.slice(0, colon).toLowerCase(), decodeEncodedWords(current.slice(colon + 1).trim()));
    }
    current = line;
  }
  if (current) {
    const colon = current.indexOf(":");
    if (colon > 0) headers.set(current.slice(0, colon).toLowerCase(), decodeEncodedWords(current.slice(colon + 1).trim()));
  }
  return headers;
}

function decodeBody(raw: string, encoding: string): string {
  const trimmed = raw.replace(/\r?\n/gu, encoding === "quoted-printable" ? "\n" : "");
  if (encoding === "base64") return Buffer.from(trimmed.replace(/\s+/gu, ""), "base64").toString("utf8");
  if (encoding === "quoted-printable") {
    return trimmed
      .replace(/=([0-9A-F]{2})/gu, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/=\r?\n/gu, "");
  }
  return raw;
}

/** `.eml`: the headers are read, the text body (or stripped HTML body) is the content. */
export function textFromEml(raw: string): ScamReadContent {
  const split = raw.search(/\r?\n\r?\n/u);
  const headerBlock = split >= 0 ? raw.slice(0, split) : raw;
  const bodyBlock = split >= 0 ? raw.slice(split + (raw.slice(split).startsWith("\r\n\r\n") ? 4 : 2)) : "";
  const headers = unfoldHeaders(headerBlock);
  const from = headers.get("from");
  const replyTo = headers.get("reply-to");
  const subject = headers.get("subject");

  let type = headers.get("content-type") ?? "text/plain";
  let encoding = (headers.get("content-transfer-encoding") ?? "7bit").toLowerCase();
  let body = bodyBlock;
  const boundary = /boundary="?([^";]+)"?/iu.exec(type)?.[1];
  if (type.toLowerCase().startsWith("multipart") && boundary) {
    const parts = bodyBlock.split(`--${boundary}`);
    let chosen: { type: string; encoding: string; content: string } | undefined;
    for (const part of parts) {
      const partSplit = part.search(/\r?\n\r?\n/u);
      if (partSplit < 0) continue;
      const partHeaders = unfoldHeaders(part.slice(0, partSplit));
      const partType = (partHeaders.get("content-type") ?? "text/plain").toLowerCase();
      const partEncoding = (partHeaders.get("content-transfer-encoding") ?? "7bit").toLowerCase();
      const content = part.slice(partSplit + (part.slice(partSplit).startsWith("\r\n\r\n") ? 4 : 2)).replace(/--\s*$/u, "");
      if (partType.startsWith("text/plain") && !chosen) chosen = { type: partType, encoding: partEncoding, content };
      if (partType.startsWith("text/html") && (!chosen || !chosen.type.startsWith("text/plain"))) {
        chosen = { type: partType, encoding: partEncoding, content };
      }
    }
    if (chosen) {
      type = chosen.type;
      encoding = chosen.encoding;
      body = chosen.content;
    }
  }
  const decoded = decodeBody(body, encoding);
  const bodyText = type.toLowerCase().startsWith("text/html") ? textFromHtml(decoded) : { text: decoded.replace(/\r\n/gu, "\n"), links: [] as ParsedLink[] };
  return composeContent({ from, replyTo, subject }, bodyText.text, bodyText.links);
}

/** Labelled sender/header lines plus the body: every evidence offset points into this text. */
export function composeContent(headers: ScamHeaders, body: string, links: readonly ParsedLink[] = []): ScamReadContent {
  const lines: string[] = [];
  if (headers.from) lines.push(`From: ${headers.from}`);
  if (headers.replyTo) lines.push(`Reply-To: ${headers.replyTo}`);
  if (headers.subject) lines.push(`Subject: ${headers.subject}`);
  const prefix = lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
  const bounded = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}` : body;
  const offset = prefix.length;
  return {
    text: `${prefix}${bounded}`,
    links: links.map((link) => ({ ...link, start: link.start + offset, end: link.end + offset })),
    headers,
    truncated: body.length > MAX_BODY,
  };
}

/** Plain text and markdown as is; the analyzer extracts markdown links and bare URLs. */
export function textFromPlain(raw: string): ScamReadContent {
  return composeContent({}, raw.replace(/\r\n/gu, "\n"));
}

/** HTML saved page. */
export function textFromHtmlContent(html: string): ScamReadContent {
  const body = textFromHtml(html);
  return composeContent({}, body.text, body.links);
}
