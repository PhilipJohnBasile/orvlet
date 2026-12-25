// Hover and completion documentation from a language server is Markdown rendered to HTML by
// @codemirror/lsp-client; this keeps only a fixed set of formatting elements (specs/file-editor.md,
// "Language intelligence"). No attributes survive except `class` on code blocks and safe `href`s.

const ALLOWED_TAGS = new Set([
  "P", "BR", "HR", "PRE", "CODE", "SPAN", "DIV", "EM", "STRONG", "B", "I", "U", "S", "DEL", "SMALL",
  "UL", "OL", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "TABLE", "THEAD", "TBODY", "TR",
  "TH", "TD", "A", "SUP", "SUB", "KBD",
]);
const DROPPED_WITH_CONTENT = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "SVG", "MATH", "IMG", "VIDEO", "AUDIO", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "LINK", "META"]);

function safeHref(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^(https?:|mailto:|#)/iu.test(trimmed) ? trimmed : null;
}

function clean(node: Node, document: Document): Node | null {
  if (node.nodeType === 3) return document.createTextNode(node.textContent ?? "");
  if (node.nodeType !== 1) return null;
  const element = node as Element;
  const tag = element.tagName.toUpperCase();
  if (DROPPED_WITH_CONTENT.has(tag)) return null;
  const children = [...element.childNodes].map((child) => clean(child, document)).filter((child): child is Node => child !== null);
  if (!ALLOWED_TAGS.has(tag)) {
    const fragment = document.createDocumentFragment();
    for (const child of children) fragment.appendChild(child);
    return fragment;
  }
  const copy = document.createElement(tag.toLowerCase());
  if ((tag === "CODE" || tag === "PRE" || tag === "SPAN") && element.getAttribute("class")) {
    copy.setAttribute("class", element.getAttribute("class")!.replace(/[^\w\s-]/gu, ""));
  }
  if (tag === "A") {
    const href = safeHref(element.getAttribute("href"));
    if (href) {
      copy.setAttribute("href", href);
      copy.setAttribute("rel", "noopener noreferrer");
      copy.setAttribute("target", "_blank");
    }
  }
  for (const child of children) copy.appendChild(child);
  return copy;
}

export function sanitizeLanguageServerHtml(html: string): string {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(`<body>${html}</body>`, "text/html");
  const output = document.createElement("div");
  for (const child of Array.from(parsed.body.childNodes)) {
    const cleaned = clean(child, document);
    if (cleaned) output.appendChild(cleaned);
  }
  return output.innerHTML;
}
