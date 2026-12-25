import { stripInlineMarkdown } from "@/v4/assistantCopyFormats.js";

// "Copy as image": lays out an assistant turn's text on a canvas and encodes a PNG locally
// (specs/conversation-actions.md "Copying an assistant turn"). No library, no network.

export type CopyImageLineStyle = "body" | "heading" | "code" | "blank";

export interface CopyImageLine {
  text: string;
  style: CopyImageLineStyle;
}

export interface CopyImageLayout {
  lines: CopyImageLine[];
  truncated: boolean;
}

export const COPY_IMAGE_CONTENT_WIDTH = 720;
export const COPY_IMAGE_MAX_HEIGHT = 8000;
const COPY_IMAGE_PADDING = 24;
const LINE_HEIGHT: Record<CopyImageLineStyle, number> = {
  body: 22,
  heading: 28,
  code: 20,
  blank: 12,
};

/** Classifies markdown lines into styled display lines (markup removed, code kept verbatim). */
export function classifyCopyImageLines(markdown: string): CopyImageLine[] {
  const lines: CopyImageLine[] = [];
  let inFence = false;
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s{0,3}(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      lines.push({ text: raw.replace(/\t/g, "  "), style: "code" });
      continue;
    }
    if (raw.trim().length === 0) {
      lines.push({ text: "", style: "blank" });
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
    const text = stripInlineMarkdown(heading ? heading[1]! : raw);
    lines.push({ text, style: heading ? "heading" : "body" });
  }
  return lines;
}

/**
 * Wraps lines to maxWidth with the given measure function and stops at maxHeight, appending "…"
 * when text was cut. Words longer than a line are broken by character.
 */
export function layoutCopyImageLines(
  lines: readonly CopyImageLine[],
  measure: (text: string, style: CopyImageLineStyle) => number,
  maxWidth: number,
  maxHeight: number,
): CopyImageLayout {
  const output: CopyImageLine[] = [];
  let height = 0;
  const push = (line: CopyImageLine): boolean => {
    const next = height + LINE_HEIGHT[line.style];
    if (next > maxHeight) return false;
    height = next;
    output.push(line);
    return true;
  };
  for (const line of lines) {
    if (line.style === "blank" || line.text.length === 0) {
      if (!push({ text: "", style: "blank" })) return { lines: output, truncated: true };
      continue;
    }
    const wrapped: string[] = [];
    let current = "";
    for (const token of line.text.split(/(\s+)/)) {
      const candidate = current + token;
      if (measure(candidate, line.style) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current.trim().length > 0) wrapped.push(current.trimEnd());
      current = token.trimStart();
      while (current.length > 1 && measure(current, line.style) > maxWidth) {
        let cut = current.length - 1;
        while (cut > 1 && measure(current.slice(0, cut), line.style) > maxWidth) cut -= 1;
        wrapped.push(current.slice(0, cut));
        current = current.slice(cut);
      }
    }
    if (current.length > 0) wrapped.push(current);
    for (const text of wrapped) {
      if (!push({ text, style: line.style })) {
        const last = output.at(-1);
        if (last) last.text = `${last.text}…`;
        return { lines: output, truncated: true };
      }
    }
  }
  while (output.at(-1)?.style === "blank") output.pop();
  return { lines: output, truncated: false };
}

export function measureCopyImageHeight(lines: readonly CopyImageLine[]): number {
  return lines.reduce((sum, line) => sum + LINE_HEIGHT[line.style], 0) + COPY_IMAGE_PADDING * 2;
}

interface CopyImageTheme {
  background: string;
  foreground: string;
  subtle: string;
  sansFamily: string;
  monoFamily: string;
}

function readCopyImageTheme(): CopyImageTheme {
  const root = document.body ?? document.documentElement;
  const style = getComputedStyle(root);
  const rootStyle = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) =>
    rootStyle.getPropertyValue(name).trim() || fallback;
  return {
    background: token("--color-background", style.backgroundColor || "#ffffff"),
    foreground: token("--color-foreground", style.color || "#111827"),
    subtle: token("--color-surface", "#f3f4f6"),
    sansFamily: style.fontFamily || "system-ui, sans-serif",
    monoFamily: token("--font-mono", "ui-monospace, SFMono-Regular, Menlo, monospace"),
  };
}

function fontFor(style: CopyImageLineStyle, theme: CopyImageTheme): string {
  if (style === "heading") return `600 17px ${theme.sansFamily}`;
  if (style === "code") return `13px ${theme.monoFamily}`;
  return `14px ${theme.sansFamily}`;
}

/** Renders the text to a PNG blob with the current theme colors. */
export async function renderAssistantTextToPng(markdown: string): Promise<Blob> {
  const theme = readCopyImageTheme();
  const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context is unavailable");
  const measure = (text: string, style: CopyImageLineStyle) => {
    context.font = fontFor(style, theme);
    return context.measureText(text).width;
  };
  const layout = layoutCopyImageLines(
    classifyCopyImageLines(markdown),
    measure,
    COPY_IMAGE_CONTENT_WIDTH,
    COPY_IMAGE_MAX_HEIGHT - COPY_IMAGE_PADDING * 2,
  );
  const width = COPY_IMAGE_CONTENT_WIDTH + COPY_IMAGE_PADDING * 2;
  const height = measureCopyImageHeight(layout.lines);
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  context.scale(scale, scale);
  context.fillStyle = theme.background;
  context.fillRect(0, 0, width, height);
  context.textBaseline = "top";
  let y = COPY_IMAGE_PADDING;
  for (const line of layout.lines) {
    const lineHeight = LINE_HEIGHT[line.style];
    if (line.style === "code") {
      context.fillStyle = theme.subtle;
      context.fillRect(COPY_IMAGE_PADDING - 8, y, COPY_IMAGE_CONTENT_WIDTH + 16, lineHeight);
    }
    if (line.text) {
      context.font = fontFor(line.style, theme);
      context.fillStyle = theme.foreground;
      context.fillText(line.text, COPY_IMAGE_PADDING, y + (line.style === "heading" ? 5 : 3));
    }
    y += lineHeight;
  }
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))));
  });
}
