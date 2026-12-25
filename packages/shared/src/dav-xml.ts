// Bounded DAV XML subset: namespaces, text and elements only; no DTD or entity expansion.
import { DavTransportError } from "./dav-transport.js";

export interface DavElement {
  name: string;
  namespace: string;
  children: DavElement[];
  text: string;
  inner: string;
}
const DAV = "DAV:";
const fail = (): never => { throw new DavTransportError("malformed"); };

export function decodeDavXml(value: string): string {
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#x[\da-f]+;|#\d+;)/iu.test(value)) return fail();
  return value.replace(/&([^;\s]+);/gu, (_match, entity: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (named[entity] !== undefined) return named[entity]!;
    const numeric = /^#x[\da-f]+$/iu.test(entity) ? Number.parseInt(entity.slice(2), 16)
      : /^#\d+$/u.test(entity) ? Number(entity.slice(1)) : -1;
    if (!(numeric === 9 || numeric === 10 || numeric === 13 ||
      (numeric >= 32 && numeric <= 0x10ffff && !(numeric >= 0xd800 && numeric <= 0xdfff)))) return fail();
    return String.fromCodePoint(numeric);
  });
}

export function parseDavXml(xml: string): DavElement {
  if (/<!DOCTYPE|<!ENTITY|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/iu.test(xml)) return fail();
  type Frame = { node: DavElement; qualified: string; namespaces: Record<string, string>; start: number };
  const stack: Frame[] = [];
  let root: DavElement | undefined;
  let offset = 0;
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<[^>]*>|[^<]+/gu;
  for (const match of xml.matchAll(tokens)) {
    if (match.index !== offset) return fail();
    const token = match[0]; offset += token.length;
    if (token.startsWith("<!--") || token.startsWith("<?")) continue;
    if (!token.startsWith("<") || token.startsWith("<![CDATA[")) {
      const text = token.startsWith("<![CDATA[") ? token.slice(9, -3) : decodeDavXml(token);
      if (stack.length) stack.at(-1)!.node.text += text;
      else if (text.trim()) return fail();
      continue;
    }
    if (token.startsWith("</")) {
      const frame = stack.pop();
      if (!frame || token !== `</${frame.qualified}>`) return fail();
      frame.node.inner = xml.slice(frame.start, match.index);
      continue;
    }
    const tag = /^<([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)([\s\S]*?)(\/?)>$/u.exec(token);
    if (!tag || stack.length >= 64) return fail();
    const namespaces = { ...stack.at(-1)?.namespaces };
    const attributes = tag[2]!;
    let consumed = "";
    const seen = new Set<string>();
    for (const attribute of attributes.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/gu)) {
      consumed += attribute[0];
      const key = attribute[1]!;
      if (seen.has(key)) return fail();
      seen.add(key);
      if (key === "xmlns") namespaces[""] = decodeDavXml(attribute[2] ?? attribute[3]!);
      else if (key.startsWith("xmlns:")) namespaces[key.slice(6)] = decodeDavXml(attribute[2] ?? attribute[3]!);
    }
    if (consumed.trim() !== attributes.trim()) return fail();
    const qualified = tag[1]!;
    const parts = qualified.split(":");
    const namespace = namespaces[parts.length === 2 ? parts[0]! : ""] ?? "";
    if (parts.length === 2 && !namespace) return fail();
    const node: DavElement = { name: parts.at(-1)!, namespace, children: [], text: "", inner: "" };
    if (stack.length) stack.at(-1)!.node.children.push(node);
    else { if (root) return fail(); root = node; }
    if (!tag[3]) stack.push({ node, namespaces, qualified, start: offset });
  }
  if (!root || offset !== xml.length || stack.length) return fail();
  return root;
}

export function davChild(node: DavElement, name: string, namespace = DAV): DavElement | undefined {
  return node.children.find((child) => child.name === name && child.namespace === namespace);
}

export interface DavResponse {
  href: string;
  /** Response summary only; required properties must be checked individually. */
  status: number;
  props: DavElement[];
  propertyStatuses: Array<{ name: string; namespace: string; status: number }>;
}

export function davResponses(xml: string): DavResponse[] {
  const root = parseDavXml(xml);
  if (root.name !== "multistatus" || root.namespace !== DAV) return fail();
  return root.children.map((node) => {
    if (node.name !== "response" || node.namespace !== DAV) return fail();
    const href = davChild(node, "href")?.text.trim();
    if (!href) return fail();
    const code = (entry: DavElement) => {
      const value = davChild(entry, "status")?.text;
      const status = value && /^HTTP\/\d(?:\.\d)? (\d{3})(?: |$)/u.exec(value.trim());
      return status ? Number(status[1]) : fail();
    };
    const propstats = node.children.filter((child) => child.name === "propstat" && child.namespace === DAV);
    const good = propstats.filter((entry) => code(entry) >= 200 && code(entry) < 300);
    return { href, status: good.length ? 200 : propstats.length ? code(propstats[0]!) : code(node),
      props: good.flatMap((entry) => davChild(entry, "prop")?.children ?? []),
      propertyStatuses: propstats.flatMap((entry) => (davChild(entry, "prop")?.children ?? [])
        .map(({ name, namespace }) => ({ name, namespace, status: code(entry) }))) };
  });
}
