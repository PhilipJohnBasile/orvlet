// specs/tui.md, "Inline image previews": placeholder plus an optional bounded preview.
import { kittySequence, sixelSequence } from "./terminal-image-encode.js";
import type { TerminalGraphics } from "./terminal-graphics.js";
import { dataUrlBytes, decodePng, downscale } from "./terminal-image-png.js";

export const PREVIEW_MAX_COLS = 40;
export const PREVIEW_MAX_ROWS = 12;
export const PREVIEW_CELL_PX = { width: 8, height: 16 } as const;
export const PREVIEW_MAX_OUTPUT_BYTES = 256 * 1024;

export type TranscriptImage = { label: string; dataUrl?: string };

export function imagePlaceholder(label: string): string {
  // eslint-disable-next-line no-control-regex -- labels are model/user text and must not carry escapes.
  return `[image: ${label.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, 120)}]`;
}

/** The preview escape sequence plus its reserved newlines; undefined when it cannot be drawn. */
export function imagePreview(dataUrl: string, graphics: TerminalGraphics): string | undefined {
  if (graphics === "none") return undefined;
  const bytes = dataUrlBytes(dataUrl);
  const decoded = bytes && decodePng(bytes);
  if (!decoded) return undefined;
  const image = downscale(decoded, PREVIEW_MAX_COLS * PREVIEW_CELL_PX.width, PREVIEW_MAX_ROWS * PREVIEW_CELL_PX.height);
  const cols = Math.ceil(image.width / PREVIEW_CELL_PX.width);
  const rows = Math.ceil(image.height / PREVIEW_CELL_PX.height);
  const body = graphics === "kitty"
    ? kittySequence(image, cols, rows)
    : `\n`.repeat(rows) + `\u001b[${rows}A` + sixelSequence(image) + `\u001b[${rows}B`;
  if (body.length > PREVIEW_MAX_OUTPUT_BYTES) return undefined;
  return graphics === "kitty" ? body + "\n".repeat(rows) : body;
}

/** Placeholder line(s) for each image, each followed by its preview when the terminal can draw one. */
export function imageBlocks(images: readonly TranscriptImage[] | undefined, graphics: TerminalGraphics): string {
  return (images ?? []).map((image) => {
    const preview = image.dataUrl ? imagePreview(image.dataUrl, graphics) : undefined;
    return `${imagePlaceholder(image.label)}\n${preview ?? ""}`;
  }).join("");
}
