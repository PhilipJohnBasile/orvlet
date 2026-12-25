// Keeping an inline chart or diagram (specs/inline-visualization.md, "Keep a visual", row 1850):
// the standalone HTML page for "Download as HTML" and "Save as artifact". The page holds the SVG as
// an <img> data URL, so nothing in the diagram can run script or load a resource, and it declares no
// capabilities.

function escapeHtml(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** A self-contained HTML page showing the SVG on its background, titled for the artifact tab. */
export function visualHtmlDocument(input: { svg: string; title?: string; background: string }): string {
  const title = escapeHtml((input.title ?? "").trim() || "Chart");
  const background = /^[#\w(),.% -]{1,64}$/u.test(input.background) ? input.background : "#ffffff";
  const src = `data:image/svg+xml;base64,${toBase64(input.svg)}`;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>html,body{margin:0;background:${background};}body{display:flex;justify-content:center;padding:24px;}img{max-width:100%;height:auto;}</style>`,
    "</head>",
    "<body>",
    `<img alt="${title}" src="${src}">`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export type KeepVisualAction = "copyImage" | "svg" | "html" | "artifact";

/** The actions every inline chart or diagram offers, in menu order. */
export const KEEP_VISUAL_ACTIONS: ReadonlyArray<{ action: KeepVisualAction; label: string }> = [
  { action: "copyImage", label: "Copy as image" },
  { action: "svg", label: "Download as SVG" },
  { action: "html", label: "Download as HTML" },
  { action: "artifact", label: "Save as artifact" },
];
