// First-party zero-dependency XML/HTML markup extractor for merchant feeds and JSON-LD product pages.
// Replaces cheerio (-17 transitive npm packages; specs/native-dependency-diet-and-license-reduction.md).

export interface XmlElementNode {
  name: string;
  attributes: Record<string, string>;
  children: XmlElementNode[];
  textParts: string[];
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

export function decodeMarkupEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeMarkupEntities(val);
  }
  return attrs;
}

export function elementText(node: XmlElementNode): string {
  const parts: string[] = [...node.textParts];
  for (const child of node.children) parts.push(elementText(child));
  return parts.join("");
}

export function parseXmlDocument(xml: string): XmlElementNode {
  const root: XmlElementNode = { name: "#document", attributes: {}, children: [], textParts: [] };
  const stack: XmlElementNode[] = [root];
  let cursor = 0;
  const len = xml.length;

  while (cursor < len) {
    const lt = xml.indexOf("<", cursor);
    if (lt === -1) {
      stack[stack.length - 1]!.textParts.push(decodeMarkupEntities(xml.slice(cursor)));
      break;
    }
    if (lt > cursor) {
      stack[stack.length - 1]!.textParts.push(decodeMarkupEntities(xml.slice(cursor, lt)));
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const close = end === -1 ? len : end;
      stack[stack.length - 1]!.textParts.push(xml.slice(lt + 9, close));
      cursor = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      cursor = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      cursor = end === -1 ? len : end + 1;
      continue;
    }
    const gt = xml.indexOf(">", lt + 1);
    if (gt === -1) break;
    const inside = xml.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (!inside) continue;

    if (inside.startsWith("/")) {
      const closeName = inside.slice(1).trim().toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i]!.name.toLowerCase() === closeName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const clean = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceIdx = clean.search(/\s/u);
    const name = spaceIdx === -1 ? clean : clean.slice(0, spaceIdx);
    const attrText = spaceIdx === -1 ? "" : clean.slice(spaceIdx + 1);
    const node: XmlElementNode = {
      name,
      attributes: parseAttributes(attrText),
      children: [],
      textParts: [],
    };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

export function findElementsByTagNames(root: XmlElementNode, names: ReadonlySet<string>): XmlElementNode[] {
  const result: XmlElementNode[] = [];
  const walk = (node: XmlElementNode) => {
    if (names.has(node.name.toLowerCase())) result.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return result;
}

export function findDirectChildText(root: XmlElementNode, parentName: string, childName: string): string {
  const parents = findElementsByTagNames(root, new Set([parentName.toLowerCase()]));
  for (const parent of parents) {
    for (const child of parent.children) {
      if (child.name.toLowerCase() === childName.toLowerCase()) {
        const text = elementText(child).trim();
        if (text) return text;
      }
    }
  }
  return "";
}

/** Extracts text bodies of all <script type="application/ld+json"> tags from an HTML document. */
export function extractJsonLdScriptBlocks(html: string): string[] {
  const blocks: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[1] ?? "");
    const type = (attrs.type ?? "").split(";")[0]?.trim().toLowerCase();
    if (type === "application/ld+json") {
      blocks.push(match[2] ?? "");
    }
  }
  return blocks;
}
