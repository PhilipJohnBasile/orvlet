import { createUuid } from "@orvlet/shared";
import type {
  BoardShape,
  WhiteboardPoint,
  WhiteboardStroke,
  WhiteboardStrokeStyle,
  WhiteboardSloppiness,
} from "@orvlet/shared/whiteboard-board";
import { exportInkColor } from "@orvlet/shared/whiteboard-board";
import { drawBoardShape } from "@/lib/whiteboardCanvas.js";

export type { WhiteboardPoint, WhiteboardStroke, WhiteboardStrokeStyle, WhiteboardSloppiness };

export interface WhiteboardSnapshot {
  strokes: WhiteboardStroke[];
  shapes: BoardShape[];
}

export interface WhiteboardDocument {
  id: string;
  name: string;
  width: number;
  height: number;
  strokes: WhiteboardStroke[];
  shapes: BoardShape[];
  /** Local undo/redo history; never written to the board file. */
  history: WhiteboardSnapshot[];
  future: WhiteboardSnapshot[];
  createdAt: number;
  updatedAt: number;
}

interface WhiteboardAddToChatPayload {
  workspacePath: string;
  workspaceIdentity?: string;
  boardId: string;
}

const WHITEBOARD_CANVAS_WIDTH = 1280;
const WHITEBOARD_CANVAS_HEIGHT = 800;
export const WHITEBOARD_DEFAULT_COLOR = "#f8fafc";
export const WHITEBOARD_ADD_TO_CHAT_EVENT = "orvlet:add-whiteboard-to-chat";
const WHITEBOARD_BACKGROUND_COLOR = "#ffffff";
const WHITEBOARD_DARK_BACKGROUND = "#1e1e1e";

export function buildWhiteboardWorkspaceKey({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return workspaceIdentity?.trim() || workspacePath;
}

export function createWhiteboardDocument(params: {
  existingNames: readonly string[];
  defaultNamePrefix: string;
}): WhiteboardDocument {
  const now = Date.now();
  return {
    id: `whiteboard:${createUuid()}`,
    name: createUniqueWhiteboardName(params.existingNames, params.defaultNamePrefix),
    width: WHITEBOARD_CANVAS_WIDTH,
    height: WHITEBOARD_CANVAS_HEIGHT,
    strokes: [],
    shapes: [],
    history: [],
    future: [],
    createdAt: now,
    updatedAt: now,
  };
}

function createUniqueWhiteboardName(
  existingNames: readonly string[],
  defaultNamePrefix: string,
): string {
  const normalizedPrefix = defaultNamePrefix.trim() || "Whiteboard";
  const usedNames = new Set(existingNames.map((name) => name.trim()));
  let index = 1;
  while (usedNames.has(`${normalizedPrefix} ${index}`)) {
    index += 1;
  }
  return `${normalizedPrefix} ${index}`;
}

export function createWhiteboardStroke(params: {
  tool: WhiteboardStroke["tool"];
  color: string;
  width: number;
  points: WhiteboardPoint[];
  dash?: WhiteboardStrokeStyle;
  opacity?: number;
  sloppiness?: WhiteboardSloppiness;
}): WhiteboardStroke {
  return {
    id: `stroke:${createUuid()}`,
    tool: params.tool,
    color: params.color,
    width: params.width,
    points: params.points,
    ...(params.dash === undefined ? {} : { dash: params.dash }),
    ...(params.opacity === undefined ? {} : { opacity: params.opacity }),
    ...(params.sloppiness === undefined ? {} : { sloppiness: params.sloppiness }),
  };
}

export function drawWhiteboardDocument(
  context: CanvasRenderingContext2D,
  board: Pick<WhiteboardDocument, "height" | "strokes" | "shapes" | "width">,
  options: {
    backgroundColor?: string;
    dotColor?: string;
    lightCanvas?: boolean;
    draftStroke?: WhiteboardStroke | null;
    draftShape?: BoardShape | null;
    scale?: number;
    /** Export uses dark ink for near-white colours on white paper. */
    forExport?: boolean;
  } = {},
) {
  const scale = options.scale ?? 1;
  const lightCanvas = options.lightCanvas === true || options.forExport === true;
  const backgroundColor = options.backgroundColor ?? (lightCanvas ? WHITEBOARD_BACKGROUND_COLOR : WHITEBOARD_DARK_BACKGROUND);
  context.save();
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, board.width, board.height);
  context.fillStyle = backgroundColor;
  context.fillRect(0, 0, board.width, board.height);
  if (options.forExport !== true) {
    context.fillStyle = options.dotColor ?? (lightCanvas ? "#d4d4d8" : "#34343a");
    for (let x = 12; x < board.width; x += 24) {
      for (let y = 12; y < board.height; y += 24) {
        context.fillRect(x, y, 1.5, 1.5);
      }
    }
  }
  for (const stroke of [...board.strokes, ...(options.draftStroke ? [options.draftStroke] : [])]) {
    drawWhiteboardStroke(context, stroke, backgroundColor, lightCanvas);
  }
  for (const shape of [...board.shapes, ...(options.draftShape ? [options.draftShape] : [])]) {
    drawBoardShape(context, shape, { forExport: lightCanvas });
  }
  context.restore();
}

function drawWhiteboardStroke(
  context: CanvasRenderingContext2D,
  stroke: WhiteboardStroke,
  backgroundColor: string,
  forExport: boolean,
) {
  const firstPoint = stroke.points[0];
  if (!firstPoint) {
    return;
  }

  context.save();
  context.globalCompositeOperation = "source-over";
  context.globalAlpha = stroke.opacity ?? 1;
  const ink = stroke.tool === "eraser" ? backgroundColor : forExport ? exportInkColor(stroke.color) : stroke.color;
  context.strokeStyle = ink;
  context.fillStyle = ink;
  context.lineWidth = stroke.width;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.setLineDash(stroke.dash === "dashed" ? [14, 10] : stroke.dash === "dotted" ? [2, 7] : []);

  if (stroke.points.length === 1) {
    context.beginPath();
    context.arc(firstPoint.x, firstPoint.y, stroke.width / 2, 0, Math.PI * 2);
    context.fill();
    context.restore();
    return;
  }

  const points = stroke.sloppiness
    ? stroke.points.map((point, index) => {
        const phase = index * 1.7 + Math.round(point.x * 0.05) + Math.round(point.y * 0.03);
        return {
          x: point.x + Math.sin(phase) * stroke.sloppiness! * 1.2,
          y: point.y + Math.cos(phase * 1.3) * stroke.sloppiness! * 1.2,
        };
      })
    : stroke.points;
  context.beginPath();
  context.moveTo(points[0]!.x, points[0]!.y);
  for (const point of points.slice(1)) {
    context.lineTo(point.x, point.y);
  }
  context.stroke();
  context.restore();
}

function exportWhiteboardDataUrl(board: WhiteboardDocument): string {
  const canvas = document.createElement("canvas");
  canvas.width = board.width;
  canvas.height = board.height;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Canvas context is unavailable.");
  }
  drawWhiteboardDocument(context, board, { forExport: true, backgroundColor: WHITEBOARD_BACKGROUND_COLOR });
  return canvas.toDataURL("image/png");
}

export function whiteboardPngBytes(board: WhiteboardDocument): Uint8Array<ArrayBuffer> {
  const dataUrl = exportWhiteboardDataUrl(board);
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) {
    throw new Error("Whiteboard image data is invalid.");
  }
  const binary = atob(dataUrl.slice(commaIndex + 1));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function createWhiteboardPngFile(board: WhiteboardDocument): File {
  return new File([whiteboardPngBytes(board)], `${sanitizeWhiteboardFilename(board.name)}.png`, {
    type: "image/png",
  });
}

export function isWhiteboardAddToChatEvent(
  event: Event,
): event is CustomEvent<WhiteboardAddToChatPayload> {
  return (
    event.type === WHITEBOARD_ADD_TO_CHAT_EVENT &&
    typeof CustomEvent !== "undefined" &&
    event instanceof CustomEvent &&
    isWhiteboardAddToChatPayload(event.detail)
  );
}

export function dispatchWhiteboardAddToChat(payload: WhiteboardAddToChatPayload): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  const event = new CustomEvent(WHITEBOARD_ADD_TO_CHAT_EVENT, {
    cancelable: true,
    detail: payload,
  });
  return !window.dispatchEvent(event);
}

function sanitizeWhiteboardFilename(name: string): string {
  const normalizedName = Array.from(name.trim().replace(/[<>:"/\\|?*]+/gu, "-"))
    .filter((character) => character.charCodeAt(0) >= 32)
    .join("");
  return normalizedName.replace(/^\.+|\.+$/gu, "") || "whiteboard";
}

function isWhiteboardAddToChatPayload(value: unknown): value is WhiteboardAddToChatPayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const payload = value as Partial<WhiteboardAddToChatPayload>;
  return (
    typeof payload.workspacePath === "string" &&
    payload.workspacePath.length > 0 &&
    typeof payload.boardId === "string" &&
    payload.boardId.length > 0 &&
    (payload.workspaceIdentity === undefined || typeof payload.workspaceIdentity === "string")
  );
}
