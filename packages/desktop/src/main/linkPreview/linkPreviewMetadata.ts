// Bounded HTML metadata and raster signature parsing for Main-owned link previews.
import { LINK_PREVIEW_MAX_DESCRIPTION_CHARS, LINK_PREVIEW_MAX_TITLE_CHARS } from "@orvlet/shared";
export const LINK_PREVIEW_MAX_HTML_BYTES = 512 * 1024;

// ── HTML ──

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/giu, (whole, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function clean(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const value = decodeHtmlEntities(text)
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export interface ParsedPreviewMetadata {
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
}

/** Reads the preview fields from a page's head with a bounded text parser. Never runs anything. */
export function parsePreviewMetadata(html: string): ParsedPreviewMetadata {
  const bounded = html.slice(0, LINK_PREVIEW_MAX_HTML_BYTES).replace(/<!--[\s\S]*?-->/gu, "");
  const boundary = /<\/head\s*>|<body\b/iu.exec(bounded)?.index ?? bounded.length;
  const head = bounded.slice(0, boundary).replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "");
  const meta = new Map<string, string>();
  for (const tag of head.matchAll(/<meta\b([^>]{0,2000})>/giu)) {
    const attributes = new Map<string, string>();
    for (const attribute of (tag[1] ?? "").matchAll(
      /([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/giu,
    )) {
      attributes.set(
        attribute[1]!.toLowerCase(),
        attribute[2] ?? attribute[3] ?? attribute[4] ?? "",
      );
    }
    const key = (attributes.get("property") ?? attributes.get("name") ?? "").toLowerCase();
    const content = attributes.get("content");
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }
  const titleTag = /<title\b[^>]*>([\s\S]{0,2000}?)<\/title>/iu.exec(head)?.[1];
  const title = clean(
    meta.get("og:title") ?? meta.get("twitter:title") ?? titleTag,
    LINK_PREVIEW_MAX_TITLE_CHARS,
  );
  const description = clean(
    meta.get("og:description") ?? meta.get("twitter:description") ?? meta.get("description"),
    LINK_PREVIEW_MAX_DESCRIPTION_CHARS,
  );
  const siteName = clean(meta.get("og:site_name"), 100);
  const image = (
    meta.get("og:image:secure_url") ??
    meta.get("og:image") ??
    meta.get("twitter:image")
  )?.trim();
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(image ? { image: decodeHtmlEntities(image) } : {}),
  };
}

const IMAGE_SIGNATURES: Array<[string, (bytes: Buffer) => boolean]> = [
  [
    "image/png",
    (bytes) =>
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  ],
  ["image/jpeg", (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ["image/gif", (bytes) => bytes.subarray(0, 4).toString("latin1") === "GIF8"],
  [
    "image/webp",
    (bytes) =>
      bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
      bytes.subarray(8, 12).toString("latin1") === "WEBP",
  ],
];

/** The image type when both the declared type and the first bytes agree; SVG is never accepted. */
export function sniffPreviewImage(contentType: string | undefined, bytes: Buffer): string | null {
  const declared = contentType?.split(";")[0]?.trim().toLowerCase();
  const match = IMAGE_SIGNATURES.find(([type]) => type === declared);
  return match && match[1](bytes) ? match[0] : null;
}
