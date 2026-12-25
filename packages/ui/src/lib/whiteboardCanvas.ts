// Canvas drawing and hit testing for board shapes (row 2370). The board file validation and the
// SVG export live in @orvlet/shared/whiteboard-board; this module only paints those same shapes.
import {
  type BoardShape,
  type WhiteboardArrowType,
  type WhiteboardPoint,
  type WhiteboardStroke,
  type WhiteboardStrokeStyle,
  exportInkColor,
  shapeBounds,
} from "@orvlet/shared/whiteboard-board";

export const TEXT_FONT_STACK = '"Bradley Hand", "Noteworthy", "Comic Sans MS", cursive';

export interface DrawShapeOptions {
  forExport?: boolean;
  draft?: boolean;
}

const dashArray = (style: WhiteboardStrokeStyle | undefined) => (style === "dashed" ? [14, 10] : style === "dotted" ? [2, 7] : []);
const ink = (colour: string, forExport: boolean) => (forExport ? exportInkColor(colour) : colour);

function ellipsePath(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number) {
  context.beginPath();
  context.ellipse(x + width / 2, y + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
}

function polygon(context: CanvasRenderingContext2D, points: readonly WhiteboardPoint[], close: boolean) {
  context.beginPath();
  context.moveTo(points[0]!.x, points[0]!.y);
  for (const point of points.slice(1)) context.lineTo(point.x, point.y);
  if (close) context.closePath();
}

const boxPoints = (x: number, y: number, width: number, height: number): WhiteboardPoint[] => [
  { x, y },
  { x: x + width, y },
  { x: x + width, y: y + height },
  { x, y: y + height },
];

function arrowPath(shape: Extract<BoardShape, { kind: "line" | "arrow" }>): WhiteboardPoint[] {
  const { x, y, x2, y2 } = shape;
  const type: WhiteboardArrowType = shape.arrowType ?? "straight";
  if (type === "elbow") {
    const midX = (x + x2) / 2;
    return [
      { x, y },
      { x: midX, y },
      { x: midX, y: y2 },
      { x: x2, y: y2 },
    ];
  }
  if (type === "curve") {
    const steps = 18;
    const dx = x2 - x;
    const dy = y2 - y;
    const cx = (x + x2) / 2 - dy * 0.2;
    const cy = (y + y2) / 2 + dx * 0.2;
    return Array.from({ length: steps + 1 }, (_, index) => {
      const t = index / steps;
      const one = 1 - t;
      return { x: one * one * x + 2 * one * t * cx + t * t * x2, y: one * one * y + 2 * one * t * cy + t * t * y2 };
    });
  }
  return [
    { x, y },
    { x: x2, y: y2 },
  ];
}

function drawArrowHead(context: CanvasRenderingContext2D, shape: Extract<BoardShape, { kind: "line" | "arrow" }>, forExport: boolean) {
  if ((shape.arrowhead ?? (shape.kind === "arrow" ? "arrow" : "none")) !== "arrow") return;
  const path = arrowPath(shape);
  const tip = path.at(-1)!;
  const previous = path.at(-2) ?? path[0]!;
  const angle = Math.atan2(tip.y - previous.y, tip.x - previous.x);
  const length = Math.max(10, shape.strokeWidth * 2.6);
  context.beginPath();
  context.moveTo(tip.x - Math.cos(angle - 0.42) * length, tip.y - Math.sin(angle - 0.42) * length);
  context.lineTo(tip.x, tip.y);
  context.lineTo(tip.x - Math.cos(angle + 0.42) * length, tip.y - Math.sin(angle + 0.42) * length);
  context.strokeStyle = ink(shape.stroke, forExport);
  context.lineWidth = shape.strokeWidth;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.stroke();
}

function wrapText(context: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/u)) {
      const candidate = line ? `${line} ${word}` : word;
      if (context.measureText(candidate).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}

type OutlinedShape = Extract<BoardShape, { width: number }>;

function drawShapeOutline(context: CanvasRenderingContext2D, shape: OutlinedShape, forExport: boolean) {
  context.save();
  context.globalAlpha = shape.opacity ?? 1;
  context.strokeStyle = ink(shape.stroke, forExport);
  context.lineWidth = shape.strokeWidth;
  context.lineJoin = "round";
  context.lineCap = "round";
  context.setLineDash(dashArray(shape.dash));
  if (shape.kind === "note") {
    context.fillStyle = shape.fill;
    context.beginPath();
    context.rect(shape.x, shape.y, shape.width, shape.height);
    context.fill();
  } else if (shape.fill) {
    context.fillStyle = shape.fill;
    context.beginPath();
    context.rect(shape.x, shape.y, shape.width, shape.height);
    context.fill();
  }
  if (shape.kind === "ellipse") {
    ellipsePath(context, shape.x, shape.y, shape.width, shape.height);
    if (shape.fill) context.fill();
    context.stroke();
  } else if (shape.kind === "diamond") {
    const points = [
      { x: shape.x + shape.width / 2, y: shape.y },
      { x: shape.x + shape.width, y: shape.y + shape.height / 2 },
      { x: shape.x + shape.width / 2, y: shape.y + shape.height },
      { x: shape.x, y: shape.y + shape.height / 2 },
    ];
    polygon(context, points, true);
    if (shape.fill) context.fill();
    context.stroke();
  } else {
    const points = boxPoints(shape.x, shape.y, shape.width, shape.height);
    polygon(context, points, true);
    if (shape.fill || shape.kind === "note") context.fill();
    context.stroke();
    if (shape.sloppiness && shape.sloppiness > 0) {
      context.globalAlpha = (shape.opacity ?? 1) * 0.36;
      context.setLineDash([]);
      polygon(
        context,
        points.map((point, index) => ({ x: point.x + Math.sin(index * 2.1) * shape.sloppiness! * 1.1, y: point.y + Math.cos(index * 1.7) * shape.sloppiness! * 1.1 })),
        true,
      );
      context.stroke();
    }
  }
  context.restore();
}

export function drawBoardShape(context: CanvasRenderingContext2D, shape: BoardShape, options: DrawShapeOptions = {}) {
  const forExport = options.forExport === true;
  if (shape.kind === "line" || shape.kind === "arrow") {
    context.save();
    context.globalAlpha = shape.opacity ?? 1;
    context.strokeStyle = ink(shape.stroke, forExport);
    context.lineWidth = shape.strokeWidth;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.setLineDash(dashArray(shape.dash));
    const points = arrowPath(shape);
    polygon(context, points, false);
    context.stroke();
    if (shape.sloppiness && shape.sloppiness > 0) {
      context.globalAlpha = (shape.opacity ?? 1) * 0.35;
      polygon(
        context,
        points.map((point, index) => ({ x: point.x + Math.sin(index * 1.9) * shape.sloppiness! * 1.2, y: point.y + Math.cos(index * 1.4) * shape.sloppiness! * 1.2 })),
        false,
      );
      context.stroke();
    }
    drawArrowHead(context, shape, forExport);
    context.restore();
    return;
  }
  if (shape.kind === "text") {
    context.save();
    context.globalAlpha = shape.opacity ?? 1;
    context.fillStyle = ink(shape.fill, forExport);
    context.font = `${shape.size}px ${TEXT_FONT_STACK}`;
    context.textBaseline = "alphabetic";
    shape.text.split("\n").forEach((line, index) => context.fillText(line, shape.x, shape.y + index * shape.size * 1.25));
    context.restore();
    return;
  }
  drawShapeOutline(context, shape as OutlinedShape, forExport);
  if (shape.kind === "note") {
    context.save();
    context.globalAlpha = shape.opacity ?? 1;
    context.fillStyle = "#1e1e1e";
    context.font = '18px "Bradley Hand", "Noteworthy", "Comic Sans MS", cursive';
    context.textBaseline = "top";
    const lines = wrapText(context, shape.text || "Note", Math.max(20, shape.width - 24));
    lines.slice(0, Math.max(1, Math.floor((shape.height - 20) / 24))).forEach((line, index) => {
      context.fillText(line, shape.x + 12, shape.y + 12 + index * 24);
    });
    context.restore();
  }
  if (shape.kind === "frame") {
    context.save();
    context.globalAlpha = Math.max(0.55, shape.opacity ?? 1);
    context.fillStyle = "#94a3b8";
    context.font = '600 16px ui-sans-serif, system-ui, sans-serif';
    context.fillText("Frame", shape.x + 10, shape.y - 8);
    context.restore();
  }
}

export function drawStrokeOverlay(context: CanvasRenderingContext2D, stroke: WhiteboardStroke, scale: number) {
  context.save();
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.globalAlpha = stroke.opacity ?? 1;
  context.strokeStyle = stroke.color;
  context.lineWidth = stroke.width;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.setLineDash(dashArray(stroke.dash));
  if (stroke.points.length > 0) {
    context.beginPath();
    context.moveTo(stroke.points[0]!.x, stroke.points[0]!.y);
    for (const point of stroke.points.slice(1)) context.lineTo(point.x, point.y);
    context.stroke();
  }
  context.restore();
}

export function distanceToSegment(point: WhiteboardPoint, start: WhiteboardPoint, end: WhiteboardPoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
}

/** The topmost shape under a point, or null. Lines and arrows are hit within 10 canvas pixels. */
export function hitTestShape(shapes: readonly BoardShape[], point: WhiteboardPoint): BoardShape | null {
  for (let index = shapes.length - 1; index >= 0; index -= 1) {
    const shape = shapes[index]!;
    if (shape.kind === "line" || shape.kind === "arrow") {
      const path = arrowPath(shape);
      for (let step = 1; step < path.length; step += 1) {
        if (distanceToSegment(point, path[step - 1]!, path[step]!) <= Math.max(10, shape.strokeWidth)) return shape;
      }
      continue;
    }
    const bounds = shapeBounds(shape);
    if (point.x >= bounds.x - 6 && point.x <= bounds.x + bounds.width + 6 && point.y >= bounds.y - 6 && point.y <= bounds.y + bounds.height + 6) {
      return shape;
    }
  }
  return null;
}

export function endpointHandles(shape: BoardShape): WhiteboardPoint[] {
  if (shape.kind === "line" || shape.kind === "arrow") {
    return [
      { x: shape.x, y: shape.y },
      { x: shape.x2, y: shape.y2 },
    ];
  }
  return [];
}

export function cornerHandles(shape: BoardShape): WhiteboardPoint[] {
  const bounds = shapeBounds(shape);
  return [
    { x: bounds.x, y: bounds.y },
    { x: bounds.x + bounds.width, y: bounds.y },
    { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
    { x: bounds.x, y: bounds.y + bounds.height },
  ];
}
