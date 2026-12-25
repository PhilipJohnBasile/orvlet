// Board file, SVG export and atomic assistant edits for the shared whiteboard (row 2370,
// specs/whiteboard-shared-board.md). Pure, and shared by the file editor's pane and the assistant's
// Whiteboard tool.
export interface WhiteboardPoint { x: number; y: number; }
export interface WhiteboardStroke {
  id: string;
  tool: "pen" | "eraser";
  color: string;
  width: number;
  points: WhiteboardPoint[];
}
export interface WhiteboardDocument {
  id: string;
  name: string;
  width: number;
  height: number;
  strokes: WhiteboardStroke[];
  updatedAt: number;
}

export const WHITEBOARD_FILE_FORMAT = "orvlet-whiteboard";
export const WHITEBOARD_FILE_VERSION = 1;
export const MAX_BOARD_STROKES = 2_000;
export const MAX_BOARD_SHAPES = 500;
export const MAX_STROKE_POINTS = 20_000;
export const MAX_BOARD_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SHAPE_TEXT = 500;

const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u;

export type BoardShape =
  | { id: string; kind: "rect" | "ellipse"; x: number; y: number; width: number; height: number; stroke: string; strokeWidth: number; fill?: string }
  | { id: string; kind: "line"; x: number; y: number; x2: number; y2: number; stroke: string; strokeWidth: number }
  | { id: string; kind: "text"; x: number; y: number; size: number; fill: string; text: string };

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
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function validateShape(value: unknown, width: number, height: number): Result<BoardShape> {
  if (!value || typeof value !== "object") return fail("A shape must be an object.");
  const shape = value as Record<string, unknown>;
  if (typeof shape.id !== "string" || shape.id.length === 0 || shape.id.length > 64) return fail("A shape needs an id of 1 to 64 characters.");
  const inside = (x: unknown, y: unknown) => isNumber(x) && isNumber(y) && x >= 0 && x <= width && y >= 0 && y <= height;
  const colour = (c: unknown) => typeof c === "string" && COLOR.test(c);
  switch (shape.kind) {
    case "rect":
    case "ellipse":
      if (!inside(shape.x, shape.y) || !isNumber(shape.width) || !isNumber(shape.height) || shape.width <= 0 || shape.height <= 0 || (shape.x as number) + shape.width > width || (shape.y as number) + shape.height > height) return fail(`Shape ${shape.id} must lie inside the ${width} by ${height} canvas.`);
      if (!colour(shape.stroke) || !isNumber(shape.strokeWidth) || shape.strokeWidth < 1 || shape.strokeWidth > 40 || (shape.fill !== undefined && !colour(shape.fill))) return fail(`Shape ${shape.id} has an invalid colour or width.`);
      return { ok: true, value: shape as unknown as BoardShape };
    case "line":
      if (!inside(shape.x, shape.y) || !inside(shape.x2, shape.y2)) return fail(`Shape ${shape.id} must lie inside the ${width} by ${height} canvas.`);
      if (!colour(shape.stroke) || !isNumber(shape.strokeWidth) || shape.strokeWidth < 1 || shape.strokeWidth > 40) return fail(`Shape ${shape.id} has an invalid colour or width.`);
      return { ok: true, value: shape as unknown as BoardShape };
    case "text":
      if (!inside(shape.x, shape.y)) return fail(`Shape ${shape.id} must lie inside the ${width} by ${height} canvas.`);
      if (!isNumber(shape.size) || shape.size < 8 || shape.size > 200 || !colour(shape.fill)) return fail(`Shape ${shape.id} has an invalid size or colour.`);
      if (typeof shape.text !== "string" || shape.text.length === 0 || shape.text.length > MAX_SHAPE_TEXT) return fail(`Shape ${shape.id} text must be 1 to ${MAX_SHAPE_TEXT} characters.`);
      return { ok: true, value: shape as unknown as BoardShape };
    default:
      return fail(`Shape ${String(shape.id)} has an unknown kind.`);
  }
}

/** Applies every operation or none. The user's strokes are never touched. */
export function applyBoardOperations(shapes: readonly BoardShape[], operations: readonly BoardOperation[], width: number, height: number): Result<BoardShape[]> {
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

const escapeXml = (text: string) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
const round = (value: number) => Math.round(value * 100) / 100;

export function whiteboardToSvg(board: Pick<WhiteboardDocument, "width" | "height" | "strokes">, shapes: readonly BoardShape[]): string {
  const parts: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${board.width}" height="${board.height}" viewBox="0 0 ${board.width} ${board.height}">`, `<rect width="${board.width}" height="${board.height}" fill="#ffffff"/>`];
  for (const stroke of board.strokes) {
    if (stroke.points.length === 0) continue;
    const colour = stroke.tool === "eraser" ? "#ffffff" : COLOR.test(stroke.color) ? stroke.color : "#111827";
    const points = stroke.points.map((point) => `${round(point.x)},${round(point.y)}`).join(" ");
    parts.push(`<polyline points="${points}" fill="none" stroke="${colour}" stroke-width="${round(stroke.width)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  for (const shape of shapes) {
    if (shape.kind === "rect") parts.push(`<rect x="${shape.x}" y="${shape.y}" width="${shape.width}" height="${shape.height}" fill="${shape.fill ?? "none"}" stroke="${shape.stroke}" stroke-width="${shape.strokeWidth}"/>`);
    else if (shape.kind === "ellipse") parts.push(`<ellipse cx="${shape.x + shape.width / 2}" cy="${shape.y + shape.height / 2}" rx="${shape.width / 2}" ry="${shape.height / 2}" fill="${shape.fill ?? "none"}" stroke="${shape.stroke}" stroke-width="${shape.strokeWidth}"/>`);
    else if (shape.kind === "line") parts.push(`<line x1="${shape.x}" y1="${shape.y}" x2="${shape.x2}" y2="${shape.y2}" stroke="${shape.stroke}" stroke-width="${shape.strokeWidth}" stroke-linecap="round"/>`);
    else if (shape.kind === "text") parts.push(`<text x="${shape.x}" y="${shape.y}" font-size="${shape.size}" font-family="sans-serif" fill="${shape.fill}">${escapeXml(shape.text)}</text>`);
  }
  parts.push("</svg>");
  return parts.join("\n");
}

export function boardToFile(board: WhiteboardDocument, shapes: readonly BoardShape[]): string {
  const file: BoardFile = { format: WHITEBOARD_FILE_FORMAT, version: WHITEBOARD_FILE_VERSION, id: board.id, name: board.name, width: board.width, height: board.height, strokes: board.strokes, shapes: [...shapes], updatedAt: board.updatedAt };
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
  if (!file || file.format !== WHITEBOARD_FILE_FORMAT || file.version !== WHITEBOARD_FILE_VERSION) return fail("This is not an Orvlet whiteboard file, or it is a newer version.");
  if (typeof file.id !== "string" || typeof file.name !== "string" || !isNumber(file.width) || !isNumber(file.height) || file.width < 100 || file.width > 8_000 || file.height < 100 || file.height > 8_000) return fail("The whiteboard file has an invalid id, name or size.");
  if (!Array.isArray(file.strokes) || file.strokes.length > MAX_BOARD_STROKES) return fail(`A whiteboard holds at most ${MAX_BOARD_STROKES} strokes.`);
  for (const stroke of file.strokes) {
    if (!stroke || typeof stroke.id !== "string" || (stroke.tool !== "pen" && stroke.tool !== "eraser") || typeof stroke.color !== "string" || !isNumber(stroke.width) || !Array.isArray(stroke.points) || stroke.points.length > MAX_STROKE_POINTS || !stroke.points.every((point) => point && isNumber(point.x) && isNumber(point.y))) return fail("The whiteboard file has an invalid stroke.");
  }
  if (!Array.isArray(file.shapes) || file.shapes.length > MAX_BOARD_SHAPES) return fail(`A whiteboard holds at most ${MAX_BOARD_SHAPES} shapes.`);
  for (const shape of file.shapes) {
    const checked = validateShape(shape, file.width, file.height);
    if (!checked.ok) return checked;
  }
  return { ok: true, value: { ...(file as BoardFile), updatedAt: isNumber(file.updatedAt) ? file.updatedAt : 0 } };
}

/** Where a board's editable file lives inside the project (specs/whiteboard-shared-board.md). */
export const WHITEBOARD_BOARD_DIR = ".orvlet/whiteboards";

/** A safe file name for a board id (`whiteboard:<uuid>` → `whiteboard-<uuid>.json`). */
export function whiteboardBoardFileName(boardId: string): string {
  const safe = boardId.replace(/[^a-zA-Z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 96) || "board";
  return `${safe}.json`;
}

/** The board file's workspace-relative path. */
export function whiteboardBoardPath(boardId: string): string {
  return `${WHITEBOARD_BOARD_DIR}/${whiteboardBoardFileName(boardId)}`;
}

/** The board id a file name belongs to, or null when it is not one of ours. */
export function whiteboardBoardIdFromFileName(fileName: string): string | null {
  if (!fileName.endsWith(".json")) return null;
  const base = fileName.slice(0, -".json".length);
  if (!/^whiteboard-[a-f0-9-]{8,}$/iu.test(base)) return null;
  return `whiteboard:${base.slice("whiteboard-".length)}`;
}
