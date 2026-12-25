// Sandboxed display and export of rendered SVG (specs/inline-visualization.md). Charts and Mermaid
// diagrams are shown as images: an SVG loaded as an image runs no scripts and loads no external
// resources, so nothing in a diagram can execute code or reach the network.

export interface PreparedSvg {
  svg: string;
  width: number;
  height: number;
}

const MAX_PNG_SIDE = 4096;

function parseLength(value: string | null): number | null {
  if (!value || value.endsWith("%")) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Gives the root <svg> explicit pixel width and height (from its viewBox when they are missing or
 * relative, as Mermaid writes them) so it keeps its size as an image. Pure string handling is used
 * when no DOMParser exists (tests).
 */
export function prepareSvgForImage(svg: string): PreparedSvg {
  if (typeof DOMParser === "undefined") {
    const width = Number(/\bwidth="([\d.]+)"/.exec(svg)?.[1] ?? 0);
    const height = Number(/\bheight="([\d.]+)"/.exec(svg)?.[1] ?? 0);
    return { svg, width: width || 600, height: height || 300 };
  }
  const document = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = document.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg" || document.getElementsByTagName("parsererror").length > 0) {
    throw new Error("The diagram is not valid SVG.");
  }
  const viewBox = (root.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const boxWidth = viewBox.length === 4 && viewBox[2]! > 0 ? viewBox[2]! : null;
  const boxHeight = viewBox.length === 4 && viewBox[3]! > 0 ? viewBox[3]! : null;
  const styleMaxWidth = parseLength(/max-width:\s*([\d.]+px)/.exec(root.getAttribute("style") ?? "")?.[1] ?? null);
  const width = parseLength(root.getAttribute("width")) ?? styleMaxWidth ?? boxWidth ?? 600;
  const height = parseLength(root.getAttribute("height")) ?? (boxWidth && boxHeight ? (width * boxHeight) / boxWidth : 300);
  root.setAttribute("width", String(Math.round(width)));
  root.setAttribute("height", String(Math.round(height)));
  if (!root.getAttribute("xmlns")) root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  root.removeAttribute("style");
  return { svg: new XMLSerializer().serializeToString(root), width, height };
}

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Draws the SVG (as an image) onto a canvas and returns PNG bytes. */
export async function svgToPng(prepared: PreparedSvg, scale = 2, background?: string): Promise<Blob> {
  const factor = Math.min(scale, MAX_PNG_SIDE / Math.max(prepared.width, prepared.height, 1));
  const width = Math.max(1, Math.round(prepared.width * factor));
  const height = Math.max(1, Math.round(prepared.height * factor));
  const image = new Image();
  image.decoding = "async";
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("The image could not be drawn."));
    image.src = svgDataUrl(prepared.svg);
  });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is not available.");
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(image, 0, 0, width, height);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG export failed."))), "image/png"),
  );
}

export function safeFileStem(title: string | undefined, fallback: string): string {
  const stem = (title ?? "")
    .replace(/[^\p{L}\p{N} _-]+/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 60);
  return stem || fallback;
}
