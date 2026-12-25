/* eslint-disable max-lines -- The board file format, validation, operations and SVG export are one pure contract shared by the pane and the agent tool. */
// Board file, SVG export and atomic assistant edits for the whiteboard (row 2370,
// specs/whiteboard-shared-board.md). Pure: no DOM, no filesystem, no clock.
import { z } from "zod";

export const WHITEBOARD_FILE_FORMAT = "orvlet-whiteboard";
export const WHITEBOARD_FILE_VERSION = 1;
export const MAX_BOARD_STROKES = 2_000;
export const MAX_BOARD_SHAPES = 500;
export const MAX_STROKE_POINTS = 20_000;
export const MAX_BOARD_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SHAPE_TEXT = 500;
/** The folder, inside the project, that holds each board file and its exports. */
export const WHITEBOARD_BOARD_DIRECTORY = ".orvlet/whiteboards";
export const WHITEBOARD_FILE_SUFFIX = ".orvlet-whiteboard";

const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u;

export type WhiteboardTool = "pen" | "eraser";
export type WhiteboardStrokeStyle = "solid" | "dashed" | "dotted";
export type WhiteboardSloppiness = 0 | 1 | 2;
export type WhiteboardArrowType = "straight" | "elbow" | "curve";
export type WhiteboardArrowhead = "none" | "arrow";

export interface WhiteboardPoint {
  x: number;
  y: number;
}

export interface WhiteboardStroke {
  id: string;
  tool: WhiteboardTool;
  color: string;
  width: number;
  points: WhiteboardPoint[];
  /** Optional style fields; older boards without them render solid, opaque and tidy. */
  dash?: WhiteboardStrokeStyle;
  /** 0 (invisible) to 1 (opaque). */
  opacity?: number;
  sloppiness?: WhiteboardSloppiness;
}

interface ShapeStyle {
  id: string;
  stroke: string;
  strokeWidth: number;
  dash?: WhiteboardStrokeStyle;
  opacity?: number;
  sloppiness?: WhiteboardSloppiness;
}

export type BoardShape =
  | (ShapeStyle & {
      kind: "rect" | "ellipse" | "diamond" | "frame";
      x: number;
      y: number;
      width: number;
      height: number;
      fill?: string;
    })
  | (ShapeStyle & {
      kind: "line" | "arrow";
      x: number;
      y: number;
      x2: number;
      y2: number;
      arrowType?: WhiteboardArrowType;
      arrowhead?: WhiteboardArrowhead;
    })
  | { id: string; kind: "text"; x: number; y: number; size: number; fill: string; text: string; opacity?: number }
  | (ShapeStyle & {
      kind: "note";
      x: number;
      y: number;
      width: number;
      height: number;
      fill: string;
      text: string;
    });

export interface BoardFile {
  format: typeof WHITEBOARD_FILE_FORMAT;
  version: typeof WHITEBOARD_FILE_VERSION;
  id: string;
  name: string;
  width: number;
  height: number;
  strokes: WhiteboardStroke[];
  shapes: BoardShape[];
  updatedAt: number;
}

export type BoardOperation =
  | { op: "addShape"; shape: BoardShape }
  | { op: "updateShape"; id: string; changes: Partial<Omit<BoardShape, "id" | "kind">> }
  | { op: "removeShape"; id: string }
  | { op: "clearShapes" };

type Result<T> = { ok: true; value: T } | { ok: false; problem: string };
const fail = (problem: string): { ok: false; problem: string } => ({ ok: false, problem });

const finiteNumber = z.number().finite();
const colour = z.string().regex(COLOR, "A colour is #rgb or #rrggbb.");
const dash = z.enum(["solid", "dashed", "dotted"]);
const sloppiness = z.union([z.literal(0), z.literal(1), z.literal(2)]);
const opacity = z.number().min(0).max(1);

const shapeStyle = {
  id: z.string().min(1).max(64),
  stroke: colour,
  strokeWidth: z.number().min(1).max(40),
  dash: dash.optional(),
  opacity: opacity.optional(),
  sloppiness: sloppiness.optional(),
};

const BoxShapeSchema = z
  .object({
    ...shapeStyle,
    kind: z.enum(["rect", "ellipse", "diamond", "frame"]),
    x: finiteNumber,
    y: finiteNumber,
    width: finiteNumber.positive(),
    height: finiteNumber.positive(),
    fill: colour.optional(),
  })
  .strict();

const LineShapeSchema = z
  .object({
    ...shapeStyle,
    kind: z.enum(["line", "arrow"]),
    x: finiteNumber,
    y: finiteNumber,
    x2: finiteNumber,
    y2: finiteNumber,
    arrowType: z.enum(["straight", "elbow", "curve"]).optional(),
    arrowhead: z.enum(["none", "arrow"]).optional(),
  })
  .strict();

const TextShapeSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("text"),
    x: finiteNumber,
    y: finiteNumber,
    size: z.number().min(8).max(200),
    fill: colour,
    text: z.string().min(1).max(MAX_SHAPE_TEXT),
    opacity: opacity.optional(),
  })
  .strict();

const NoteShapeSchema = z
  .object({
    ...shapeStyle,
    kind: z.literal("note"),
    x: finiteNumber,
    y: finiteNumber,
    width: finiteNumber.positive(),
    height: finiteNumber.positive(),
    fill: colour,
    text: z.string().max(MAX_SHAPE_TEXT),
  })
  .strict();

export const BoardShapeSchema = z.union([BoxShapeSchema, LineShapeSchema, TextShapeSchema, NoteShapeSchema]);

export const BoardOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("addShape"), shape: BoardShapeSchema }).strict(),
  z
    .object({
      op: z.literal("updateShape"),
      id: z.string().min(1).max(64),
      changes: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z.object({ op: z.literal("removeShape"), id: z.string().min(1).max(64) }).strict(),
  z.object({ op: z.literal("clearShapes") }).strict(),
]);

const strokeSchema = z
  .object({
    id: z.string().min(1).max(64),
    tool: z.enum(["pen", "eraser"]),
    color: colour,
    width: z.number().min(0.5).max(200),
    points: z.array(z.object({ x: finiteNumber, y: finiteNumber }).strict()).max(MAX_STROKE_POINTS),
    dash: dash.optional(),
    opacity: opacity.optional(),
    sloppiness: sloppiness.optional(),
  })
  .strict();

export function validateShape(value: unknown, width: number, height: number): Result<BoardShape> {
  const parsed = BoardShapeSchema.safeParse(value);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "A shape is not valid.");
  const shape = parsed.data as BoardShape;
  const inside = (x: number, y: number) => x >= 0 && x <= width && y >= 0 && y <= height;
  if (shape.kind === "rect" || shape.kind === "ellipse" || shape.kind === "diamond" || shape.kind === "frame" || shape.kind === "note") {
    if (!inside(shape.x, shape.y) || shape.x + shape.width > width || shape.y + shape.height > height) {
      return fail(`Shape ${shape.id} must lie inside the ${width} by ${height} canvas.`);
    }
    return { ok: true, value: shape };
  }
  if (shape.kind === "line" || shape.kind === "arrow") {
    if (!inside(shape.x, shape.y) || !inside(shape.x2, shape.y2)) {
      return fail(`Shape ${shape.id} must lie inside the ${width} by ${height} canvas.`);
    }
    return { ok: true, value: shape };
  }
  if (!inside(shape.x, shape.y)) return fail(`Shape ${shape.id} must lie inside the ${width} by ${height} canvas.`);
  return { ok: true, value: shape };
}

/** Applies every operation or none. The user's strokes are never touched. */
export function applyBoardOperations(
  shapes: readonly BoardShape[],
  operations: readonly BoardOperation[],
  width: number,
  height: number,
): Result<BoardShape[]> {
  let next = [...shapes];
  for (const [index, operation] of operations.entries()) {
    const label = `Operation ${index + 1} (${operation.op})`;
    if (operation.op === "clearShapes") {
      next = [];
    } else if (operation.op === "removeShape") {
      if (!next.some((shape) => shape.id === operation.id)) return fail(`${label}: there is no shape ${operation.id}.`);
      next = next.filter((shape) => shape.id !== operation.id);
    } else if (operation.op === "addShape") {
      const checked = validateShape(operation.shape, width, height);
      if (!checked.ok) return fail(`${label}: ${checked.problem}`);
      if (next.some((shape) => shape.id === checked.value.id)) return fail(`${label}: shape ${checked.value.id} already exists.`);
      if (next.length >= MAX_BOARD_SHAPES) return fail(`${label}: a board holds at most ${MAX_BOARD_SHAPES} shapes.`);
      next.push(checked.value);
    } else if (operation.op === "updateShape") {
      const existing = next.find((shape) => shape.id === operation.id);
      if (!existing) return fail(`${label}: there is no shape ${operation.id}.`);
      const checked = validateShape({ ...existing, ...operation.changes, id: existing.id, kind: existing.kind }, width, height);
      if (!checked.ok) return fail(`${label}: ${checked.problem}`);
      next = next.map((shape) => (shape.id === existing.id ? checked.value : shape));
    } else {
      return fail(`${label} is not a known operation.`);
    }
  }
  return { ok: true, value: next };
}

export function shapeBounds(shape: BoardShape): { x: number; y: number; width: number; height: number } {
  if (shape.kind === "line" || shape.kind === "arrow") {
    return { x: Math.min(shape.x, shape.x2), y: Math.min(shape.y, shape.y2), width: Math.abs(shape.x2 - shape.x), height: Math.abs(shape.y2 - shape.y) };
  }
  if (shape.kind === "text") {
    const width = Math.max(24, shape.text.length * shape.size * 0.6);
    return { x: shape.x, y: shape.y - shape.size, width, height: shape.size * 1.3 };
  }
  const boxed = shape as Extract<BoardShape, { width: number }>;
  return { x: boxed.x, y: boxed.y, width: boxed.width, height: boxed.height };
}

/** Moves a shape by a delta; callers clamp or revalidate before saving. */
export function moveBoardShape(shape: BoardShape, dx: number, dy: number): BoardShape {
  if (shape.kind === "line" || shape.kind === "arrow") {
    return { ...shape, x: shape.x + dx, y: shape.y + dy, x2: shape.x2 + dx, y2: shape.y2 + dy };
  }
  return { ...shape, x: shape.x + dx, y: shape.y + dy };
}

export interface BoardShapeStyle {
  stroke?: string;
  strokeWidth?: number;
  dash?: WhiteboardStrokeStyle;
  opacity?: number;
  sloppiness?: WhiteboardSloppiness;
  fill?: string;
}

/** Applies the style panel values to one shape, keeping its kind. Text uses `fill` as its colour. */
export function styleBoardShape(shape: BoardShape, style: BoardShapeStyle): BoardShape {
  if (shape.kind === "text") {
    return {
      ...shape,
      ...(style.fill ?? style.stroke ? { fill: style.fill ?? style.stroke! } : {}),
      ...(style.opacity === undefined ? {} : { opacity: style.opacity }),
    };
  }
  return {
    ...shape,
    ...(style.stroke === undefined ? {} : { stroke: style.stroke }),
    ...(style.strokeWidth === undefined ? {} : { strokeWidth: style.strokeWidth }),
    ...(style.dash === undefined ? {} : { dash: style.dash }),
    ...(style.opacity === undefined ? {} : { opacity: style.opacity }),
    ...(style.sloppiness === undefined ? {} : { sloppiness: style.sloppiness }),
    ...(style.fill === undefined ? {} : { fill: style.fill }),
  } as BoardShape;
}

export interface Point {
  x: number;
  y: number;
}

/** A deterministic hand-drawn wobble: no randomness, so an exported SVG matches the canvas. */
export function wobblePoints(points: readonly Point[], amount: number): Point[] {
  if (amount <= 0 || points.length < 2) return [...points];
  return points.map((point, index) => {
    const phase = index * 1.7 + Math.round(point.x * 0.05) + Math.round(point.y * 0.03);
    return { x: point.x + Math.sin(phase) * amount, y: point.y + Math.cos(phase * 1.3) * amount };
  });
}

const escapeXml = (text: string) =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Exports print on white paper (specs/whiteboard-shared-board.md): a near-white ink chosen for the
 * dark editing canvas is written in dark ink so the drawing stays visible in the PNG and SVG.
 */
export function exportInkColor(colour: string): string {
  const match = /^#([0-9a-fA-F]{6})$/u.exec(colour);
  if (!match) return colour;
  const value = Number.parseInt(match[1]!, 16);
  const red = (value >> 16) & 0xff;
  const green = (value >> 8) & 0xff;
  const blue = value & 0xff;
  return red * 0.2126 + green * 0.7152 + blue * 0.0722 > 236 ? "#111827" : colour;
}
const dashArray = (style: WhiteboardStrokeStyle | undefined) =>
  style === "dashed" ? ` stroke-dasharray="14 10"` : style === "dotted" ? ` stroke-dasharray="2 7" stroke-linecap="round"` : "";
const opacityAttr = (value: number | undefined) => (value === undefined || value === 1 ? "" : ` opacity="${round(value)}"`);

function linePath(shape: Extract<BoardShape, { kind: "line" | "arrow" }>): string {
  const { x, y, x2, y2 } = shape;
  if (shape.arrowType === "elbow") {
    const midX = (x + x2) / 2;
    return `M ${round(x)} ${round(y)} L ${round(midX)} ${round(y)} L ${round(midX)} ${round(y2)} L ${round(x2)} ${round(y2)}`;
  }
  if (shape.arrowType === "curve") {
    const dx = x2 - x;
    const dy = y2 - y;
    const cx = (x + x2) / 2 - dy * 0.2;
    const cy = (y + y2) / 2 + dx * 0.2;
    return `M ${round(x)} ${round(y)} Q ${round(cx)} ${round(cy)} ${round(x2)} ${round(y2)}`;
  }
  return `M ${round(x)} ${round(y)} L ${round(x2)} ${round(y2)}`;
}

function arrowHead(shape: Extract<BoardShape, { kind: "line" | "arrow" }>): string {
  if ((shape.arrowhead ?? (shape.kind === "arrow" ? "arrow" : "none")) !== "arrow") return "";
  const angle = Math.atan2(shape.y2 - shape.y, shape.x2 - shape.x);
  const length = Math.max(10, shape.strokeWidth * 2.6);
  const left = { x: shape.x2 - Math.cos(angle - 0.42) * length, y: shape.y2 - Math.sin(angle - 0.42) * length };
  const right = { x: shape.x2 - Math.cos(angle + 0.42) * length, y: shape.y2 - Math.sin(angle + 0.42) * length };
  return `<path d="M ${round(left.x)} ${round(left.y)} L ${round(shape.x2)} ${round(shape.y2)} L ${round(right.x)} ${round(right.y)}" fill="none" stroke="${exportInkColor(shape.stroke)}" stroke-width="${shape.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

function rectPoints(x: number, y: number, width: number, height: number): Point[] {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

function diamondPoints(x: number, y: number, width: number, height: number): Point[] {
  return [
    { x: x + width / 2, y },
    { x: x + width, y: y + height / 2 },
    { x: x + width / 2, y: y + height },
    { x, y: y + height / 2 },
  ];
}

function ellipsePath(x: number, y: number, width: number, height: number): string {
  const rx = width / 2;
  const ry = height / 2;
  return `M ${round(x)} ${round(y + ry)} a ${round(rx)} ${round(ry)} 0 1 0 ${round(width)} 0 a ${round(rx)} ${round(ry)} 0 1 0 ${round(-width)} 0`;
}

const pointsToPath = (points: readonly Point[], close: boolean) =>
  `${points.map((point, index) => `${index === 0 ? "M" : "L"} ${round(point.x)} ${round(point.y)}`).join(" ")}${close ? " Z" : ""}`;

export function shapeToSvg(shape: BoardShape): string {
  const style = `${opacityAttr(shape.opacity)}`;
  if (shape.kind === "text") {
    return `<text x="${round(shape.x)}" y="${round(shape.y)}" font-size="${round(shape.size)}" font-family="Bradley Hand, Noteworthy, Comic Sans MS, cursive" fill="${exportInkColor(shape.fill)}"${style}>${escapeXml(shape.text)}</text>`;
  }
  if (shape.kind === "line" || shape.kind === "arrow") {
    return `<path d="${linePath(shape)}" fill="none" stroke="${exportInkColor(shape.stroke)}" stroke-width="${round(shape.strokeWidth)}" stroke-linecap="round" stroke-linejoin="round"${dashArray(shape.dash)}${style}/>${arrowHead(shape)}`;
  }
  const boxed = shape as Extract<BoardShape, { width: number }>;
  const fill = boxed.kind === "note" ? boxed.fill : (boxed.fill ?? "none");
  const base = `fill="${fill}" stroke="${exportInkColor(boxed.stroke)}" stroke-width="${round(boxed.strokeWidth)}" stroke-linejoin="round"${dashArray(boxed.dash)}${style}`;
  if (boxed.kind === "ellipse") return `<path d="${ellipsePath(boxed.x, boxed.y, boxed.width, boxed.height)}" ${base}/>`;
  const points = boxed.kind === "diamond" ? diamondPoints(boxed.x, boxed.y, boxed.width, boxed.height) : rectPoints(boxed.x, boxed.y, boxed.width, boxed.height);
  const wobble = boxed.sloppiness ?? 0;
  const parts = [`<path d="${pointsToPath(wobble > 0 ? wobblePoints(points, wobble * 1.4) : points, true)}" ${base}/>`];
  if (shape.kind === "note") {
    parts.push(`<text x="${round(shape.x + 12)}" y="${round(shape.y + 26)}" font-size="18" font-family="Bradley Hand, Noteworthy, Comic Sans MS, cursive" fill="${exportInkColor(shape.stroke)}"${style}>${escapeXml(shape.text)}</text>`);
  }
  return parts.join("");
}

export function whiteboardToSvg(
  board: { width: number; height: number; strokes: readonly WhiteboardStroke[] },
  shapes: readonly BoardShape[],
): string {
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${board.width}" height="${board.height}" viewBox="0 0 ${board.width} ${board.height}">`,
    `<rect width="${board.width}" height="${board.height}" fill="#ffffff"/>`,
  ];
  for (const stroke of board.strokes) {
    if (stroke.points.length === 0) continue;
    const colour = stroke.tool === "eraser" ? "#ffffff" : COLOR.test(stroke.color) ? stroke.color : "#111827";
    const points = wobblePoints(stroke.points, (stroke.sloppiness ?? 0) * 1.2).map((point) => `${round(point.x)},${round(point.y)}`).join(" ");
    parts.push(
      `<polyline points="${points}" fill="none" stroke="${stroke.tool === "eraser" ? "#ffffff" : exportInkColor(colour)}" stroke-width="${round(stroke.width)}" stroke-linecap="round" stroke-linejoin="round"${dashArray(stroke.dash)}${opacityAttr(stroke.opacity)}/>`,
    );
  }
  for (const shape of shapes) parts.push(shapeToSvg(shape));
  parts.push("</svg>");
  return parts.join("\n");
}

export function boardToFile(
  board: { id: string; name: string; width: number; height: number; strokes: readonly WhiteboardStroke[]; updatedAt: number },
  shapes: readonly BoardShape[],
): string {
  const file: BoardFile = {
    format: WHITEBOARD_FILE_FORMAT,
    version: WHITEBOARD_FILE_VERSION,
    id: board.id,
    name: board.name,
    width: board.width,
    height: board.height,
    strokes: [...board.strokes],
    shapes: [...shapes],
    updatedAt: board.updatedAt,
  };
  return JSON.stringify(file);
}

export function parseWhiteboardFile(text: string): Result<BoardFile> {
  if (new TextEncoder().encode(text).byteLength > MAX_BOARD_FILE_BYTES) return fail("This whiteboard file is larger than 5 MiB.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail("This is not a whiteboard file (it is not JSON).");
  }
  const file = raw as Partial<BoardFile> | null;
  if (!file || file.format !== WHITEBOARD_FILE_FORMAT || file.version !== WHITEBOARD_FILE_VERSION) {
    return fail("This is not an Orvlet whiteboard file, or it is a newer version.");
  }
  if (
    typeof file.id !== "string" ||
    file.id.length === 0 ||
    file.id.length > 200 ||
    typeof file.name !== "string" ||
    file.name.length === 0 ||
    file.name.length > 200 ||
    typeof file.width !== "number" ||
    typeof file.height !== "number" ||
    !Number.isFinite(file.width) ||
    !Number.isFinite(file.height) ||
    file.width < 100 ||
    file.width > 8_000 ||
    file.height < 100 ||
    file.height > 8_000
  ) {
    return fail("The whiteboard file has an invalid id, name or size.");
  }
  if (!Array.isArray(file.strokes) || file.strokes.length > MAX_BOARD_STROKES) return fail(`A whiteboard holds at most ${MAX_BOARD_STROKES} strokes.`);
  for (const stroke of file.strokes) {
    const checked = strokeSchema.safeParse(stroke);
    if (!checked.success) return fail(`The whiteboard file has an invalid stroke: ${checked.error.issues[0]?.message ?? "unknown"}`);
  }
  if (!Array.isArray(file.shapes) || file.shapes.length > MAX_BOARD_SHAPES) return fail(`A whiteboard holds at most ${MAX_BOARD_SHAPES} shapes.`);
  for (const shape of file.shapes) {
    const checked = validateShape(shape, file.width, file.height);
    if (!checked.ok) return checked;
  }
  return {
    ok: true,
    value: {
      ...(file as BoardFile),
      strokes: [...(file.strokes as WhiteboardStroke[])],
      shapes: [...(file.shapes as BoardShape[])],
      updatedAt: typeof file.updatedAt === "number" && Number.isFinite(file.updatedAt) ? file.updatedAt : 0,
    },
  };
}

/** A stable, filesystem-safe stem for a board id (`whiteboard:<uuid>` becomes the uuid). */
export function whiteboardFileStem(boardId: string): string {
  const stem = boardId.replace(/^whiteboard:/u, "").replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^\.+/u, "").slice(0, 120);
  return stem || "board";
}

export function whiteboardFilePath(boardId: string): string {
  return `${WHITEBOARD_BOARD_DIRECTORY}/${whiteboardFileStem(boardId)}${WHITEBOARD_FILE_SUFFIX}`;
}

export function whiteboardHtmlFilename(name: string): string {
  return `${name.trim().replace(/[<>:"/\\|?*]+/gu, "-").replace(/^\.+/u, "").slice(0, 80) || "whiteboard"}`;
}

/** Back-compat helpers for the older `.json` board path (row 2370). */
export const WHITEBOARD_BOARD_DIR = WHITEBOARD_BOARD_DIRECTORY;

export function whiteboardBoardFileName(boardId: string): string {
  const safe = boardId.replace(/[^a-zA-Z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 96) || "board";
  return `${safe}.json`;
}

export function whiteboardBoardPath(boardId: string): string {
  return `${WHITEBOARD_BOARD_DIR}/${whiteboardBoardFileName(boardId)}`;
}

export function whiteboardBoardIdFromFileName(fileName: string): string | null {
  if (!fileName.endsWith(".json")) return null;
  const base = fileName.slice(0, -".json".length);
  if (!/^whiteboard-[a-f0-9-]{8,}$/iu.test(base)) return null;
  return `whiteboard:${base.slice("whiteboard-".length)}`;
}
