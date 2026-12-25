// Standalone HTML export of a design prototype (specs/design-mode.md, row 2896). Prototypes are already single files;
// this verifies nothing remote or executable-by-reference is in the page, so the saved file opens offline anywhere.
// Pure and browser-safe. Nothing is rewritten: a page that fails the check is reported, never silently altered.

export interface StandaloneHtmlResult {
  ok: boolean;
  html: string;
  problems: string[];
}

const REMOTE = /^\s*(?:https?:)?\/\//iu;

function attrValues(source: string, name: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "giu");
  for (const match of source.matchAll(pattern)) out.push(match[1] ?? match[2] ?? match[3] ?? "");
  return out;
}

export function toStandaloneHtml(source: string): StandaloneHtmlResult {
  const problems: string[] = [];
  const tags = [...source.matchAll(/<([A-Za-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gu)];
  for (const [, rawTag, attrs] of tags) {
    const tag = rawTag!.toLowerCase();
    const text = attrs ?? "";
    if (tag === "a" || tag === "area") continue; // navigation links are not loaded resources
    for (const name of ["src", "srcset", "poster", "data", "action", "formaction"]) {
      for (const value of attrValues(text, name)) {
        if (name === "srcset" ? value.split(",").some((part) => REMOTE.test(part)) : REMOTE.test(value)) problems.push(`<${tag} ${name}> loads a remote resource: ${value.trim().slice(0, 80)}`);
      }
    }
    if (tag === "script" && attrValues(text, "src").length > 0) problems.push("<script src> loads an external script");
    if (tag === "link") {
      const rel = attrValues(text, "rel").join(" ").toLowerCase();
      const href = attrValues(text, "href")[0] ?? "";
      if (/stylesheet|preload|prefetch|modulepreload|preconnect|dns-prefetch/u.test(rel) && href && !href.startsWith("data:")) problems.push(`<link rel="${rel}"> is an external resource: ${href.slice(0, 80)}`);
    }
    for (const style of attrValues(text, "style")) if (/url\(\s*["']?\s*(?:https?:)?\/\//iu.test(style)) problems.push(`<${tag} style> has a remote url()`);
  }
  for (const block of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu)) {
    const css = block[1] ?? "";
    if (/url\(\s*["']?\s*(?:https?:)?\/\//iu.test(css)) problems.push("<style> has a remote url()");
    if (/@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\//iu.test(css)) problems.push("<style> has a remote @import");
    if (/@import\s+(?:url\(\s*)?["']?(?!data:)/iu.test(css) && !/@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\//iu.test(css)) problems.push("<style> imports another file");
  }
  const unique = [...new Set(problems)];
  return { ok: unique.length === 0, html: source, problems: unique };
}
