export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Transform {
  scale: number;
  offset: Point;
}

export interface History<T> {
  past: T[][];
  present: T[];
  future: T[][];
}

export type AnnotationTool =
  | "select"
  | "pen"
  | "text"
  | "rectangle"
  | "ellipse"
  | "arrow"
  | "redact";

export type DrawableAnnotationTool = Exclude<AnnotationTool, "select">;

export interface Annotation {
  id: string;
  tool: DrawableAnnotationTool;
  /** Stored in natural image pixel coordinates (0..naturalWidth, 0..naturalHeight). */
  points: Point[];
  color: string;
  width: number;
  text?: string;
}

export function normalizeRect(start: Point, end: Point): Rect {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

export function getAnnotationBounds(annotation: Annotation): Rect {
  if (annotation.points.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const xs = annotation.points.map((point) => point.x);
  const ys = annotation.points.map((point) => point.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const pad = annotation.width * 2;
  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(pad * 2, maxX - minX + pad * 2),
    height: Math.max(pad * 2, maxY - minY + pad * 2),
  };
}

/** Converts client pointer coordinates to clamped natural image pixel coordinates. */
export function clientToNaturalPoint(
  client: Point,
  surfaceRect: { left: number; top: number; width: number; height: number },
  natural: Size,
): Point {
  if (surfaceRect.width <= 0 || surfaceRect.height <= 0 || natural.width <= 0 || natural.height <= 0) {
    return { x: 0, y: 0 };
  }
  const rawX = ((client.x - surfaceRect.left) / surfaceRect.width) * natural.width;
  const rawY = ((client.y - surfaceRect.top) / surfaceRect.height) * natural.height;
  return {
    x: Math.max(0, Math.min(natural.width, rawX)),
    y: Math.max(0, Math.min(natural.height, rawY)),
  };
}

export function clampOffset(offset: Point, scale: number, image: Size, viewport: Size): Point {
  const maxX = Math.max(0, (image.width * scale - viewport.width) / 2);
  const maxY = Math.max(0, (image.height * scale - viewport.height) / 2);
  return {
    x: maxX > 0 ? Math.min(maxX, Math.max(-maxX, offset.x)) : 0,
    y: maxY > 0 ? Math.min(maxY, Math.max(-maxY, offset.y)) : 0,
  };
}

export function zoomAtPoint(transform: Transform, scale: number, anchor: Point): Transform {
  const ratio = scale / transform.scale;
  return {
    scale,
    offset: {
      x: anchor.x - (anchor.x - transform.offset.x) * ratio,
      y: anchor.y - (anchor.y - transform.offset.y) * ratio,
    },
  };
}

export function updateHistory<T>(history: History<T>, present: T[]): History<T> {
  return { past: [...history.past, history.present], present, future: [] };
}

export function undoHistory<T>(history: History<T>): History<T> {
  const previous = history.past.at(-1);
  return previous
    ? {
        past: history.past.slice(0, -1),
        present: previous,
        future: [history.present, ...history.future],
      }
    : history;
}

export function redoHistory<T>(history: History<T>): History<T> {
  const next = history.future[0];
  return next
    ? {
        past: [...history.past, history.present],
        present: next,
        future: history.future.slice(1),
      }
    : history;
}
