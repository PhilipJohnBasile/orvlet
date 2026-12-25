// Sketch / annotation document model (specs/conversation-actions.md "Sketch and annotate images").
// Pure data and drawing on a 2D-context-like target; the dialog owns pointer handling.

export type SketchTool = "pen" | "arrow" | "rect" | "text";

export interface SketchPoint {
  x: number;
  y: number;
}

export type SketchShape =
  | { kind: "pen"; color: string; width: number; points: SketchPoint[] }
  | { kind: "arrow"; color: string; width: number; from: SketchPoint; to: SketchPoint }
  | { kind: "rect"; color: string; width: number; from: SketchPoint; to: SketchPoint }
  | { kind: "text"; color: string; size: number; at: SketchPoint; text: string };

export interface SketchHistory {
  shapes: SketchShape[];
}

export const SKETCH_COLORS = ["#dc2626", "#2563eb", "#16a34a", "#111827", "#ffffff"] as const;
export const SKETCH_BLANK_SIZE = { width: 1200, height: 800 } as const;
export const SKETCH_MAX_EDGE = 2400;

export function addSketchShape(history: SketchHistory, shape: SketchShape): SketchHistory {
  if (shape.kind === "pen" && shape.points.length === 0) return history;
  if (shape.kind === "text" && shape.text.trim().length === 0) return history;
  return { shapes: [...history.shapes, shape] };
}

export function undoSketchShape(history: SketchHistory): SketchHistory {
  return history.shapes.length === 0 ? history : { shapes: history.shapes.slice(0, -1) };
}

export function clearSketch(): SketchHistory {
  return { shapes: [] };
}

/** Scales an image to fit SKETCH_MAX_EDGE on its longest side, keeping the aspect ratio. */
export function fitSketchSize(width: number, height: number): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { ...SKETCH_BLANK_SIZE };
  const scale = Math.min(1, SKETCH_MAX_EDGE / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** Arrowhead points for a line from → to (two barbs of length `size`). */
export function arrowHeadPoints(
  from: SketchPoint,
  to: SketchPoint,
  size: number,
): [SketchPoint, SketchPoint] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const spread = Math.PI / 7;
  return [
    { x: to.x - size * Math.cos(angle - spread), y: to.y - size * Math.sin(angle - spread) },
    { x: to.x - size * Math.cos(angle + spread), y: to.y - size * Math.sin(angle + spread) },
  ];
}

export interface SketchDrawTarget {
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textBaseline: CanvasTextBaseline;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
}

export function drawSketchShape(target: SketchDrawTarget, shape: SketchShape): void {
  target.lineCap = "round";
  target.lineJoin = "round";
  if (shape.kind === "text") {
    target.fillStyle = shape.color;
    target.font = `600 ${shape.size}px system-ui, sans-serif`;
    target.textBaseline = "top";
    target.fillText(shape.text, shape.at.x, shape.at.y);
    return;
  }
  target.strokeStyle = shape.color;
  target.lineWidth = shape.width;
  if (shape.kind === "rect") {
    target.strokeRect(
      Math.min(shape.from.x, shape.to.x),
      Math.min(shape.from.y, shape.to.y),
      Math.abs(shape.to.x - shape.from.x),
      Math.abs(shape.to.y - shape.from.y),
    );
    return;
  }
  target.beginPath();
  if (shape.kind === "pen") {
    const [first, ...rest] = shape.points;
    if (!first) return;
    target.moveTo(first.x, first.y);
    if (rest.length === 0) target.lineTo(first.x + 0.01, first.y);
    for (const point of rest) target.lineTo(point.x, point.y);
    target.stroke();
    return;
  }
  target.moveTo(shape.from.x, shape.from.y);
  target.lineTo(shape.to.x, shape.to.y);
  const [left, right] = arrowHeadPoints(shape.from, shape.to, Math.max(12, shape.width * 4));
  target.moveTo(left.x, left.y);
  target.lineTo(shape.to.x, shape.to.y);
  target.lineTo(right.x, right.y);
  target.stroke();
}

export function sketchFileName(now: Date, annotatedName?: string): string {
  if (annotatedName) {
    const base = annotatedName.replace(/\.[^./\\]+$/, "");
    return `${base}-annotated.png`;
  }
  const pad = (value: number) => String(value).padStart(2, "0");
  return `sketch-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`;
}
