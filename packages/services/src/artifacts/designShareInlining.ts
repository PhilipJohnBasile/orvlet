// Inlines a design's local stylesheet links for sharing (row 2897), so a design that uses an applied
// design system still becomes one self-contained page. Remote and non-local links are left for the
// standalone check to refuse. Node only; reads stay inside the design's own folder.
import { dirname } from "node:path";
import { readContainedFile } from "./designSystemFiles.js";

const LINK = /<link\b[^>]*>/giu;
const STYLESHEET = /\brel\s*=\s*["']?[^"'>]*stylesheet/iu;
const HREF = /\bhref\s*=\s*["']([^"']+)["']/iu;

export async function inlineLocalStylesheets(designPath: string, html: string): Promise<string> {
  const base = dirname(designPath);
  const tags = [...html.matchAll(LINK)];
  let out = html;
  for (const match of tags) {
    const tag = match[0];
    if (!STYLESHEET.test(tag)) continue;
    const href = HREF.exec(tag)?.[1]?.trim() ?? "";
    if (!href || href.startsWith("data:") || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/iu.test(href)) continue;
    if (href.includes("..") || href.startsWith("/")) continue;
    const file = await readContainedFile(base, href.replace(/^\.\//u, "")).catch(() => null);
    if (!file) continue;
    const css = file.toString("utf8");
    if (/@import|url\(\s*["']?\s*(?:https?:)?\/\//iu.test(css)) continue;
    out = out.replace(tag, `<style data-from="${href.replace(/"/gu, "")}">\n${css}\n</style>`);
  }
  return out;
}
