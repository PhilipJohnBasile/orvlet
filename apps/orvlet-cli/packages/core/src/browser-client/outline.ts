// `tab.outline()` (row 1995, specs/browser-use.md "Structure-first page observation"): a compact,
// bounded text outline built from the existing snapshot command. It adds no browser capability.
import type { BrowserSnapshot, BrowserSnapshotElement } from "@orvlet/contracts/browser-control";

export interface OutlineOptions {
  /** At most this many lines (default 120, 1-500). */
  maxItems?: number;
  /** At most this many characters of `text` (default 4000, 500-20000). */
  maxChars?: number;
  /** Keep only nodes visible in the viewport. */
  viewportOnly?: boolean;
}

export interface PageOutline {
  url: string;
  title: string;
  text: string;
  refs: Array<{ ref: string; role?: string; name?: string }>;
  itemCount: number;
  truncated: boolean;
  chars: number;
}

export const OUTLINE_DEFAULT_MAX_ITEMS = 120;
export const OUTLINE_DEFAULT_MAX_CHARS = 4000;
const LINE_MAX_CHARS = 160;
const MAX_INDENT = 6;
const CONTAINER_NAME_MAX_CHARS = 40;
const LANDMARKS = new Set(["main", "nav", "header", "footer", "aside", "form", "section", "article", "search", "table"]);
const CONTAINERS = new Set([...LANDMARKS, "body", "ul", "ol", "li", "div", "dl", "tbody", "thead", "tfoot", "tr", "fieldset", "figure"]);
const VALUELESS_TYPES = new Set(["checkbox", "radio"]);

export function validateOutlineOptions(options: OutlineOptions): void {
  const bad = (name: string) => new TypeError(`tab.outline ${name} is not valid`);
  const range = (value: number | undefined, min: number, max: number, name: string) => {
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) throw bad(name);
  };
  range(options.maxItems, 1, 500, "maxItems");
  range(options.maxChars, 500, 20000, "maxChars");
  if (options.viewportOnly !== undefined && typeof options.viewportOnly !== "boolean") throw bad("viewportOnly");
}

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function describeLine(
  node: { tag: string; role?: string; name?: string; text?: string; ref?: string; depth: number; attributes?: Record<string, string> },
  element: BrowserSnapshotElement | undefined,
): string {
  const label = node.role || node.tag;
  const container = !node.ref && CONTAINERS.has(node.tag);
  const rawName = node.name || (node.ref ? node.attributes?.name || node.attributes?.placeholder || "" : "");
  // A container's accessible name is the text of everything inside it; only a short, explicit label is kept.
  const name = container && rawName.length > CONTAINER_NAME_MAX_CHARS ? "" : rawName;
  const text = !container && node.text && node.text !== name ? node.text : "";
  const parts = [`${"  ".repeat(Math.min(node.depth, MAX_INDENT))}${label}`];
  if (node.ref) parts[0] += `[${node.ref}]`;
  if (name) parts.push(JSON.stringify(name));
  if (text) parts.push(`: ${text}`);
  const href = node.attributes?.href;
  if (href) parts.push(`-> ${href}`);
  if (element?.value && !VALUELESS_TYPES.has(element.attributes?.type ?? "")) parts.push(`value=${JSON.stringify(element.value)}`);
  if (element?.checked === true) parts.push("checked");
  if (element?.disabled) parts.push("disabled");
  return clip(parts.join(" "), LINE_MAX_CHARS);
}

export function buildOutline(snapshot: BrowserSnapshot, options: OutlineOptions = {}): PageOutline {
  const maxItems = options.maxItems ?? OUTLINE_DEFAULT_MAX_ITEMS;
  const maxChars = options.maxChars ?? OUTLINE_DEFAULT_MAX_CHARS;
  const elements = new Map(snapshot.elements.map((element) => [element.ref, element]));
  const nodes = snapshot.dom ?? snapshot.elements.map((element) => ({
    tag: element.tag, depth: 0, inViewport: element.inViewport, ref: element.ref, role: element.role,
    name: element.name, text: element.text, attributes: element.attributes,
  }));
  const lines: string[] = [];
  const refs: PageOutline["refs"] = [];
  let used = 0;
  let truncated = snapshot.truncated || snapshot.domTruncated === true;
  let previousText = "";
  for (const node of nodes) {
    if (options.viewportOnly && !node.inViewport) continue;
    if (!node.ref && !node.role && !node.name && !node.text) continue;
    const line = describeLine(node, node.ref ? elements.get(node.ref) : undefined);
    const content = node.name || node.text || "";
    if (!node.ref && CONTAINERS.has(node.tag) && !LANDMARKS.has(node.tag) && line.trim() === node.tag) continue;
    if (!node.ref && !CONTAINERS.has(node.tag) && content && previousText.includes(content)) continue;
    if (lines.length >= maxItems || used + line.length + 1 > maxChars) { truncated = true; break; }
    lines.push(line);
    used += line.length + 1;
    if (content) previousText = content;
    if (node.ref) refs.push({ ref: node.ref, ...(node.role ? { role: node.role } : {}), ...(node.name ? { name: node.name } : {}) });
  }
  const text = lines.join("\n");
  return { url: snapshot.url, title: snapshot.title, text, refs, itemCount: lines.length, truncated, chars: text.length };
}
