/**
 * Export of a terminal recording as GIF, animated WebP or asciicast (specs/terminal-workbench.md,
 * "Recording"). Screens are drawn on a canvas with the terminal's font and colors; encoding is
 * local (@orvlet/shared/animated-image-encoders). Nothing is uploaded.
 */
import type { ITheme } from "@xterm/xterm";
import { encodeGif, muxAnimatedWebp, type RgbaFrame } from "@orvlet/shared/animated-image-encoders";
import { toAsciicast, type TerminalRecording } from "@orvlet/shared/terminal-recording";
import {
  renderRecordingFrames,
  type ScreenRasterizer,
  type ScreenSnapshot,
} from "@/terminal/terminalRecordingRender.js";

export type RecordingExportFormat = "gif" | "webp" | "cast";

const MAX_WIDTH = 2400;
const MAX_HEIGHT = 1600;
const PADDING = 8;

type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function createCanvas(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement | OffscreenCanvas; context: Canvas2D } {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (context) return { canvas, context };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Drawing is not available in this window.");
  return { canvas, context };
}

/** A rasterizer that draws cells with the terminal's font, scaled down to fit 2,400 × 1,600. */
export function createCanvasRasterizer(params: {
  cols: number;
  rows: number;
  fontFamily: string;
  fontSize: number;
  background: string;
}): ScreenRasterizer {
  const probe = createCanvas(10, 10).context;
  let fontSize = params.fontSize;
  const measure = () => {
    probe.font = `${fontSize}px ${params.fontFamily}`;
    return Math.ceil(probe.measureText("M").width);
  };
  let cellWidth = measure();
  let cellHeight = Math.ceil(fontSize * 1.3);
  const fits = () =>
    params.cols * cellWidth + PADDING * 2 <= MAX_WIDTH &&
    params.rows * cellHeight + PADDING * 2 <= MAX_HEIGHT;
  while (!fits() && fontSize > 6) {
    fontSize -= 1;
    cellWidth = measure();
    cellHeight = Math.ceil(fontSize * 1.3);
  }
  const width = params.cols * cellWidth + PADDING * 2;
  const height = params.rows * cellHeight + PADDING * 2;
  const { context } = createCanvas(width, height);
  return (screen: ScreenSnapshot) => {
    context.fillStyle = params.background;
    context.fillRect(0, 0, width, height);
    context.textBaseline = "middle";
    for (let row = 0; row < screen.rows; row += 1) {
      const cells = screen.cells[row] ?? [];
      const y = PADDING + row * cellHeight;
      for (let col = 0; col < cells.length; col += 1) {
        const cell = cells[col]!;
        if (cell.bg !== params.background) {
          context.fillStyle = cell.bg;
          context.fillRect(PADDING + col * cellWidth, y, cellWidth, cellHeight);
        }
      }
      for (let col = 0; col < cells.length; col += 1) {
        const cell = cells[col]!;
        if (cell.chars === " " || cell.chars === "") continue;
        context.font = `${cell.italic ? "italic " : ""}${cell.bold ? "bold " : ""}${fontSize}px ${params.fontFamily}`;
        context.fillStyle = cell.fg;
        context.fillText(cell.chars, PADDING + col * cellWidth, y + cellHeight / 2);
        if (cell.underline)
          context.fillRect(PADDING + col * cellWidth, y + cellHeight - 2, cellWidth, 1);
      }
    }
    return { width, height, data: context.getImageData(0, 0, width, height).data };
  };
}

async function webpStill(frame: RgbaFrame): Promise<Uint8Array> {
  const { canvas, context } = createCanvas(frame.width, frame.height);
  context.putImageData(
    new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height),
    0,
    0,
  );
  const blob =
    "convertToBlob" in canvas
      ? await canvas.convertToBlob({ type: "image/webp", quality: 0.92 })
      : await new Promise<Blob>((resolve, reject) =>
          (canvas as HTMLCanvasElement).toBlob(
            (value) => (value ? resolve(value) : reject(new Error("WebP encoding failed."))),
            "image/webp",
            0.92,
          ),
        );
  if (blob.type !== "image/webp") throw new Error("This window cannot encode WebP images.");
  return new Uint8Array(await blob.arrayBuffer());
}

export async function exportRecording(params: {
  recording: TerminalRecording;
  format: RecordingExportFormat;
  fps: number;
  theme: ITheme;
  fontFamily: string;
  fontSize: number;
  shell?: string | null;
  onProgress?: (done: number, total: number) => void;
  shouldContinue?: () => boolean;
}): Promise<{ bytes: Uint8Array; extension: string; mimeType: string }> {
  const checkCancellation = () => {
    if (params.shouldContinue && !params.shouldContinue())
      throw new Error("The export was cancelled.");
  };
  checkCancellation();
  if (params.format === "cast") {
    const text = toAsciicast(params.recording, params.shell ? { shell: params.shell } : {});
    return {
      bytes: new TextEncoder().encode(text),
      extension: "cast",
      mimeType: "application/x-asciicast",
    };
  }
  const rasterize = createCanvasRasterizer({
    cols: params.recording.cols,
    rows: params.recording.rows,
    fontFamily: params.fontFamily,
    fontSize: params.fontSize,
    background: params.theme.background ?? "#1e1e1e",
  });
  const frames = await renderRecordingFrames(
    params.recording,
    { fps: params.fps, idleLimitMs: 2000, theme: params.theme },
    rasterize,
    {
      ...(params.onProgress ? { onProgress: params.onProgress } : {}),
      ...(params.shouldContinue ? { shouldContinue: params.shouldContinue } : {}),
    },
  );
  checkCancellation();
  if (params.format === "gif")
    return { bytes: encodeGif(frames), extension: "gif", mimeType: "image/gif" };
  const stills = [];
  for (const frame of frames) {
    checkCancellation();
    const bytes = await webpStill(frame);
    checkCancellation();
    stills.push({ bytes, delayMs: frame.delayMs });
  }
  checkCancellation();
  return { bytes: muxAnimatedWebp(stills), extension: "webp", mimeType: "image/webp" };
}
