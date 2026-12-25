// Element feedback (specs/element-feedback.md): the elements of HTML and SVG artifacts (every
// element with an `id`, its tag and its text) and the duration of audio and video files, read from
// the file bytes. Pure and browser-safe (no Node imports); used by the host snapshot, the element
// edit tool and tests.

export const MARKUP_MAX_ELEMENTS = 2_000;
export const MARKUP_ELEMENT_TEXT_MAX_CHARS = 2_000;
export const MARKUP_ELEMENT_ID_PATTERN = /^[^\s"'<>&]{1,256}$/u;

export interface MarkupElement {
  /** The element's `id` attribute (the anchor's identity; never its position or coordinates). */
  id: string;
  /** Lower-case tag name (`h1`, `p`, `text`, `rect`, …). */
  tag: string;
  /** The element's text content, whitespace collapsed. */
  text: string;
}

/** A markup element with the source offsets of its content, for the element edit. */
export interface MarkupElementRange extends MarkupElement {
  /** Offset of the opening tag (document order). */
  tagStart: number;
  /** Offset right after the opening tag (`-1` for a self-closing element). */
  contentStart: number;
  /** Offset of the closing tag (`-1` for a self-closing element). */
  contentEnd: number;
  /** Whether the element contains other elements (then its text cannot be replaced as a whole). */
  hasChildElements: boolean;
}

const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT_ELEMENTS = new Set(["script", "style"]);
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<(\/?)([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gu;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeMarkupText(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (match, entity: string) => {
    const code = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : entity.startsWith("#") ? Number.parseInt(entity.slice(1), 10) : NaN;
    if (Number.isFinite(code)) return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    return ENTITIES[entity] ?? match;
  });
}

export function escapeMarkupText(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function attributeValue(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>/]+))`, "iu").exec(attributes);
  if (!match) return undefined;
  return decodeMarkupText(match[1] ?? match[2] ?? match[3] ?? "");
}

const collapse = (text: string) => text.replace(/\s+/gu, " ").trim();

interface OpenElement {
  tagStart: number;
  tag: string;
  id: string | undefined;
  textStart: number;
  contentStart: number;
  hasChildElements: boolean;
}

/**
 * Every element with an `id` in document order, with its text and the offsets of its content.
 * Lenient like a browser for unclosed tags; `script`/`style` content is not text.
 */
export function extractMarkupElementRanges(source: string): MarkupElementRange[] {
  const found: MarkupElementRange[] = [];
  const stack: OpenElement[] = [];
  let text = "";
  let last = 0;
  const close = (element: OpenElement, contentEnd: number) => {
    if (element.id === undefined || found.length >= MARKUP_MAX_ELEMENTS) return;
    found.push({
      tagStart: element.tagStart,
      id: element.id,
      tag: element.tag,
      text: collapse(text.slice(element.textStart)).slice(0, MARKUP_ELEMENT_TEXT_MAX_CHARS),
      contentStart: element.contentStart,
      contentEnd,
      hasChildElements: element.hasChildElements,
    });
  };
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(source); match; match = TOKEN.exec(source)) {
    text += decodeMarkupText(source.slice(last, match.index));
    last = TOKEN.lastIndex;
    const name = match[2]?.toLowerCase();
    if (!name) continue;
    const closing = match[1] === "/";
    const attributes = match[3] ?? "";
    if (closing) {
      const index = stack.map((entry) => entry.tag).lastIndexOf(name);
      if (index < 0) continue;
      // Elements left open inside it end where it ends (browser-like recovery).
      while (stack.length > index) close(stack.pop()!, match.index);
      continue;
    }
    for (const open of stack) open.hasChildElements = true;
    const id = attributeValue(attributes, "id");
    const validId = id !== undefined && MARKUP_ELEMENT_ID_PATTERN.test(id) ? id : undefined;
    const selfClosing = attributes.trimEnd().endsWith("/") || VOID_ELEMENTS.has(name);
    if (selfClosing) {
      if (validId !== undefined && found.length < MARKUP_MAX_ELEMENTS) {
        found.push({ tagStart: match.index, id: validId, tag: name, text: "", contentStart: -1, contentEnd: -1, hasChildElements: false });
      }
      continue;
    }
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const end = source.toLowerCase().indexOf(`</${name}`, last);
      const contentEnd = end < 0 ? source.length : end;
      if (validId !== undefined && found.length < MARKUP_MAX_ELEMENTS) {
        found.push({ tagStart: match.index, id: validId, tag: name, text: "", contentStart: last, contentEnd, hasChildElements: true });
      }
      const after = end < 0 ? source.length : source.indexOf(">", end);
      last = after < 0 ? source.length : after + 1;
      TOKEN.lastIndex = last;
      continue;
    }
    stack.push({ tagStart: match.index, tag: name, id: validId, textStart: text.length, contentStart: last, hasChildElements: false });
  }
  text += decodeMarkupText(source.slice(last));
  while (stack.length > 0) close(stack.pop()!, source.length);
  // Closing order is innermost first; report document order.
  return found.sort((left, right) => left.tagStart - right.tagStart);
}

export function extractMarkupElements(source: string): MarkupElement[] {
  return extractMarkupElementRanges(source).map(({ id, tag, text }) => ({ id, tag, text }));
}

// ---------------------------------------------------------------------------------------------
// Media duration
// ---------------------------------------------------------------------------------------------

function uint32(bytes: Uint8Array, offset: number, littleEndian = false): number {
  if (offset + 4 > bytes.length) return 0;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, littleEndian);
}

function fourCc(bytes: Uint8Array, offset: number): string {
  return offset + 4 <= bytes.length ? String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!) : "";
}

function wavDurationMs(bytes: Uint8Array): number {
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = fourCc(bytes, offset);
    const size = uint32(bytes, offset + 4, true);
    if (id === "fmt ") byteRate = uint32(bytes, offset + 16, true);
    if (id === "data") {
      const length = Math.min(size, bytes.length - offset - 8);
      return byteRate > 0 ? Math.round((length / byteRate) * 1000) : 0;
    }
    offset += 8 + size + (size % 2);
  }
  return 0;
}

function mp4DurationMs(bytes: Uint8Array): number {
  const walk = (start: number, end: number, depth: number): number => {
    let offset = start;
    while (offset + 8 <= end) {
      let size = uint32(bytes, offset);
      const type = fourCc(bytes, offset + 4);
      let header = 8;
      if (size === 1) {
        size = uint32(bytes, offset + 8) * 2 ** 32 + uint32(bytes, offset + 12);
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header) return 0;
      if (type === "moov" && depth === 0) return walk(offset + header, Math.min(end, offset + size), 1);
      if (type === "mvhd") {
        const body = offset + header;
        const version = bytes[body] ?? 0;
        const timescale = version === 1 ? uint32(bytes, body + 20) : uint32(bytes, body + 12);
        const duration = version === 1 ? uint32(bytes, body + 24) * 2 ** 32 + uint32(bytes, body + 28) : uint32(bytes, body + 16);
        return timescale > 0 ? Math.round((duration / timescale) * 1000) : 0;
      }
      offset += size;
    }
    return 0;
  };
  return walk(0, bytes.length, 0);
}

/** Duration in milliseconds of a WAV, MP4, M4A or MOV file (0 when it cannot be read). */
export function mediaDurationMs(bytes: Uint8Array): number {
  if (fourCc(bytes, 0) === "RIFF" && fourCc(bytes, 8) === "WAVE") return wavDurationMs(bytes);
  if (fourCc(bytes, 4) === "ftyp" || fourCc(bytes, 4) === "moov" || fourCc(bytes, 4) === "mdat") return mp4DurationMs(bytes);
  return 0;
}

/** `m:ss.t` for a time in milliseconds. */
export function formatMediaTime(ms: number): string {
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths % 10}`;
}
