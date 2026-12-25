// Trusted browser bundle only. Source enters as data through a single exported page function.
// Uses Orvlet's zero-dependency first-party SVG Mermaid and native Chromium 146 MathML Core renderers.
import { renderMermaidToSvg, renderTexToMathML } from "@orvlet/shared/native-syntax";
import {
  admittedGraphicalSource, isTuiRasterRequest, TUI_RASTER_LIMITS,
  type TuiRasterRequest,
} from "./app-markdown-raster.js";

declare global {
  interface Window { orvletRenderMarkdown(request: TuiRasterRequest): Promise<{ width: number; height: number }> }
}
const host = document.getElementById("render");
if (!host) throw new Error("invalid-assets");
let generation = 0;
function admitSvg(svg: string): SVGElement {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  if (doc.querySelector("parsererror") || doc.documentElement.localName !== "svg") throw new Error("invalid-source");
  const localFragment = /^#[a-zA-Z0-9_-]+$/u;
  const admitReferences = (value: string) => {
    // Parse each whole url() target before checking the remainder. Optional-quote regexes
    // can backtrack and mistake a quoted local fragment for an external reference.
    const remainder = value.replace(/url\s*\(([^)]*)\)/giu, (_match, raw: string) => {
      let target = raw.trim();
      if (target.startsWith("'") || target.startsWith('"')) {
        if (target.length < 2 || target.at(-1) !== target[0]) throw new Error("invalid-source");
        target = target.slice(1, -1);
      }
      if (!localFragment.test(target)) throw new Error("invalid-source");
      return "";
    });
    if (/url\s*\(|@import|javascript:|https?:|data:|file:|\\/iu.test(remainder)) throw new Error("invalid-source");
  };
  for (const el of doc.querySelectorAll("*")) {
    if (["script", "foreignObject", "iframe", "image", "a", "use", "animate", "set", "feImage"].includes(el.localName)) {
      throw new Error("invalid-source");
    }
    for (const attr of Array.from(el.attributes)) {
      // Mermaid emits the canonical xmlns URI. It declares SVG identity and never fetches it.
      if (attr.namespaceURI === "http://www.w3.org/2000/xmlns/") {
        if (attr.name === "xmlns" && attr.value === "http://www.w3.org/2000/svg"
          || attr.name === "xmlns:xlink" && attr.value === "http://www.w3.org/1999/xlink") continue;
        throw new Error("invalid-source");
      }
      if (/^on/iu.test(attr.name) || /href$/iu.test(attr.name) && !localFragment.test(attr.value)
        || attr.localName === "base" && attr.namespaceURI === "http://www.w3.org/XML/1998/namespace") {
        throw new Error("invalid-source");
      }
      admitReferences(attr.value);
    }
  }
  for (const style of doc.querySelectorAll("style")) {
    admitReferences(style.textContent ?? "");
  }
  return document.importNode(doc.documentElement, true) as unknown as SVGElement;
}
window.orvletRenderMarkdown = async (request) => {
  if (!isTuiRasterRequest(request) || !admittedGraphicalSource(request.kind, request.source)) throw new Error("invalid-source");
  const id = ++generation;
  host.replaceChildren();
  host.style.width = String(request.widthCells * 8) + "px";
  host.style.backgroundColor = request.theme === "dark" ? "#161a1d" : "#ffffff";
  host.style.color = request.theme === "dark" ? "#f2f2f2" : "#161a1d";
  if (request.kind === "mermaid") {
    const rendered = renderMermaidToSvg("graphical_" + String(id), request.source, {
      theme: request.theme === "dark" ? "dark" : "default",
    });
    if (id !== generation) throw new Error("cancelled");
    host.replaceChildren(admitSvg(rendered.svg));
    const svg = host.querySelector("svg")!;
    svg.style.maxWidth = "100%";
    svg.style.height = "auto";
  } else {
    host.innerHTML = renderTexToMathML(request.source, { displayMode: true, throwOnError: true });
  }
  await document.fonts.ready;
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const rect = host.getBoundingClientRect();
  const width = Math.ceil(rect.width);
  const height = Math.ceil(rect.height);
  if (id !== generation || width < 1 || height < 1 || height > 4096
    || width * height > TUI_RASTER_LIMITS.pixels) throw new Error("invalid-raster");
  return { width, height };
};
