/* eslint-disable max-lines -- The pane keeps canvas input, selection, persistence effects and export actions in one component so pointer state and the board store stay in sync; the pure drawing and chrome live in separate modules. */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEventHandler } from "react";
import { createUuid } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import {
  WHITEBOARD_DEFAULT_COLOR,
  createWhiteboardStroke,
  dispatchWhiteboardAddToChat,
  drawWhiteboardDocument,
  whiteboardPngBytes,
  type WhiteboardPoint,
  type WhiteboardStroke,
} from "@/lib/whiteboard.js";
import {
  MAX_BOARD_FILE_BYTES,
  boardToFile,
  moveBoardShape,
  parseWhiteboardFile,
  shapeBounds,
  whiteboardFilePath,
  whiteboardToSvg,
  type BoardShape,
} from "@orvlet/shared/whiteboard-board";
import { endpointHandles, hitTestShape, TEXT_FONT_STACK } from "@/lib/whiteboardCanvas.js";
import { useWhiteboardStore } from "@/store/whiteboardStore.js";
import {
  WhiteboardBottomBar,
  WhiteboardHelpDialog,
  WhiteboardHint,
  WhiteboardMenu,
  WhiteboardStylePanel,
  WhiteboardToolbar,
  TOOL_SHORTCUTS,
  type PaneTool,
  type WhiteboardStyleValues,
} from "@/whiteboard/WhiteboardChrome.js";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const POLL_MS = 1_200;
const SAVE_DEBOUNCE_MS = 260;

type DragState =
  | { mode: "create"; start: WhiteboardPoint; shape: BoardShape }
  | { mode: "move"; shape: BoardShape; start: WhiteboardPoint }
  | { mode: "endpoint"; shape: Extract<BoardShape, { kind: "line" | "arrow" }>; which: 1 | 2 }
  | { mode: "pan"; startX: number; startY: number; scrollLeft: number; scrollTop: number };

function clampZoom(value: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

function boardFilePath(workspacePath: string, boardId: string) {
  return `${workspacePath.replace(/\/+$/u, "")}/${whiteboardFilePath(boardId)}`;
}

function makeTextShape(point: WhiteboardPoint, values: WhiteboardStyleValues): BoardShape {
  return { id: `shape:${createUuid()}`, kind: "text", x: point.x, y: point.y, size: 30, fill: values.color, text: "Text", opacity: values.opacity };
}

function makeShape(tool: PaneTool, start: WhiteboardPoint, end: WhiteboardPoint, values: WhiteboardStyleValues): BoardShape | null {
  const id = `shape:${createUuid()}`;
  const base = {
    id,
    stroke: values.color,
    strokeWidth: values.strokeWidth,
    ...(values.dash === "solid" ? {} : { dash: values.dash }),
    ...(values.opacity === 1 ? {} : { opacity: values.opacity }),
    ...(values.sloppiness === 0 ? {} : { sloppiness: values.sloppiness }),
  };
  if (tool === "line" || tool === "arrow") {
    // A zero-length provisional shape is allowed here so pointer-down can start the drag;
    // the commit path rejects a line or arrow shorter than 8 board units.
    return {
      ...base,
      kind: tool,
      x: start.x,
      y: start.y,
      x2: end.x,
      y2: end.y,
      arrowType: values.arrowType,
      arrowhead: values.arrowhead,
    };
  }
  if (tool !== "rect" && tool !== "diamond" && tool !== "ellipse" && tool !== "note" && tool !== "frame") return null;
  let x = Math.min(start.x, end.x);
  let y = Math.min(start.y, end.y);
  let width = Math.abs(end.x - start.x);
  let height = Math.abs(end.y - start.y);
  if (width < 12 || height < 12) {
    width = tool === "note" ? 220 : 160;
    height = tool === "note" ? 150 : 100;
    x = Math.min(start.x, 1280 - width);
    y = Math.min(start.y, 800 - height);
  }
  if (tool === "note") {
    return { ...base, kind: "note", x, y, width, height, fill: "#fde68a", text: "Note" };
  }
  return { ...base, kind: tool, x, y, width, height };
}

export function WhiteboardPane({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  boardId,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  boardId: string;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const services = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const files = services.fileService;
  const board = useWhiteboardStore((state) => {
    const key = workspaceIdentity?.trim() || workspacePath;
    return state.workspaces[key]?.boardsById[boardId];
  });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const draftStrokeRef = useRef<WhiteboardStroke | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const hydratedRef = useRef(false);
  const writingRef = useRef(false);
  const shaRef = useRef("");
  const lastTextRef = useRef("");
  const [tool, setTool] = useState<PaneTool>("pen");
  const [values, setValues] = useState<WhiteboardStyleValues>({
    color: WHITEBOARD_DEFAULT_COLOR,
    strokeWidth: 4,
    dash: "solid",
    sloppiness: 0,
    arrowType: "straight",
    arrowhead: "arrow",
    opacity: 1,
  });
  const [zoom, setZoom] = useState(1);
  const [fitScale, setFitScale] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [draftShape, setDraftShape] = useState<BoardShape | null>(null);
  const [dragPreview, setDragPreview] = useState<BoardShape | null>(null);
  const [pointEdit, setPointEdit] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [styleOpen, setStyleOpen] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [isDarkTheme, setIsDarkTheme] = useState(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setIsDarkTheme(document.documentElement.classList.contains("dark"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  const [status, setStatus] = useState<string | null>(null);

  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const displayScale = fitScale * zoom;
  const selected = useMemo(() => board?.shapes.find((shape) => shape.id === selectedId) ?? null, [board, selectedId]);
  const editingShape = useMemo(() => board?.shapes.find((shape) => shape.id === editingId) ?? null, [board, editingId]);
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;

  const storeParams = useCallback(
    () => ({ workspacePath, workspaceIdentity, boardId: boardIdRef.current }),
    [workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    setNameDraft(board?.name ?? "");
  }, [board?.id, board?.name]);

  useEffect(() => {
    if (!selected) return;
    const isText = selected.kind === "text";
    setValues((current) => ({
      ...current,
      color: isText ? selected.fill : selected.stroke,
      strokeWidth: isText ? current.strokeWidth : selected.strokeWidth,
      dash: selected.kind === "text" ? current.dash : (selected.dash ?? "solid"),
      sloppiness: selected.kind === "text" ? current.sloppiness : (selected.sloppiness ?? 0),
      opacity: selected.opacity ?? 1,
      arrowType: selected.kind === "line" || selected.kind === "arrow" ? (selected.arrowType ?? "straight") : current.arrowType,
      arrowhead: selected.kind === "line" || selected.kind === "arrow" ? (selected.arrowhead ?? (selected.kind === "arrow" ? "arrow" : "none")) : current.arrowhead,
    }));
  }, [selected]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element || !board) return;
    const measure = () => {
      const width = element.clientWidth - 28;
      const height = element.clientHeight - 28;
      if (width <= 0 || height <= 0) return;
      setFitScale(Math.min(1, width / board.width, height / board.height));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [board?.width, board?.height, board]);

  const renderCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !board) return;
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(board.width * ratio);
    const pixelHeight = Math.round(board.height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    const rootStyle = typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
    const themeBackground = rootStyle?.getPropertyValue("--color-background").trim();
    drawWhiteboardDocument(context, board, {
      draftStroke: draftStrokeRef.current,
      draftShape: dragPreview ?? draftShape,
      scale: ratio,
      lightCanvas: !isDarkTheme,
      backgroundColor: themeBackground || (isDarkTheme ? "#131316" : "#ffffff"),
      dotColor: isDarkTheme ? "rgba(255, 255, 255, 0.16)" : "rgba(24, 24, 27, 0.16)",
    });
    if (selected) {
      context.save();
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const bounds = shapeBounds(selected);
      context.strokeStyle = isDarkTheme ? "#818cf8" : "#3a5fc0";
      context.lineWidth = 1.5;
      context.setLineDash([7, 5]);
      context.strokeRect(bounds.x - 5, bounds.y - 5, bounds.width + 10, bounds.height + 10);
      context.setLineDash([]);
      if (selected.kind === "line" || selected.kind === "arrow") {
        for (const handle of endpointHandles(selected)) {
          context.beginPath();
          context.arc(handle.x, handle.y, 6, 0, Math.PI * 2);
          context.fillStyle = isDarkTheme ? "#818cf8" : "#3a5fc0";
          context.fill();
          context.strokeStyle = isDarkTheme ? "#111827" : "#ffffff";
          context.lineWidth = 2;
          context.stroke();
        }
      } else if (pointEdit) {
        const bounds2 = shapeBounds(selected);
        context.strokeStyle = "rgba(129,140,248,0.5)";
        context.strokeRect(bounds2.x, bounds2.y, bounds2.width, bounds2.height);
      }
      context.restore();
    }
  }, [board, dragPreview, draftShape, isDarkTheme, pointEdit, selected]);

  useEffect(() => {
    renderCanvas();
  }, [renderCanvas]);

  useEffect(() => {
    setSelectedId((current) => (current && board?.shapes.some((shape) => shape.id === current) ? current : null));
  }, [board?.shapes]);

  // Load the board from its project file; a new board creates the file so the assistant can find it.
  useEffect(() => {
    if (!board) return;
    let cancelled = false;
    hydratedRef.current = false;
    shaRef.current = "";
    lastTextRef.current = "";
    const path = boardFilePath(workspacePath, boardId);
    void (async () => {
      try {
        const read = await files.readWorkspaceTextFile({ workspaceRoot: workspacePath, path });
        if (cancelled) return;
        if (read.status === "ok") {
          const parsed = parseWhiteboardFile(read.content);
          if (parsed.ok) {
            shaRef.current = read.version.sha256;
            lastTextRef.current = read.content;
            useWhiteboardStore.getState().replaceBoardContent({
              ...storeParams(),
              name: parsed.value.name,
              strokes: parsed.value.strokes,
              shapes: parsed.value.shapes,
              updatedAt: parsed.value.updatedAt,
              replaceStrokes: true,
              recordHistory: false,
            });
          } else {
            setStatus(parsed.problem);
          }
        } else if (read.status === "missing") {
          const text = boardToFile(board, board.shapes);
          const created = await files.writeWorkspaceTextFile({ workspaceRoot: workspacePath, path, content: text, expectedSha256: "", create: true });
          if (created.status === "saved") {
            shaRef.current = created.version.sha256;
            lastTextRef.current = text;
          }
        } else {
          setStatus(read.message);
        }
      } catch (error) {
        logger.warn("[Whiteboard] Could not load the board file", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        if (!cancelled) hydratedRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
    // The store functions are stable; the board identity and project root define the file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, workspacePath, workspaceIdentity, files]);

  // Save user edits back to the board file (debounced; conflicts merge the assistant's shapes).
  useEffect(() => {
    if (!board || !hydratedRef.current) return;
    const text = boardToFile(board, board.shapes);
    if (text === lastTextRef.current) return;
    const timer = window.setTimeout(() => {
      const path = boardFilePath(workspacePath, boardId);
      const run = async () => {
        writingRef.current = true;
        try {
          const saved = await files.writeWorkspaceTextFile({
            workspaceRoot: workspacePath,
            path,
            content: text,
            expectedSha256: shaRef.current,
            create: true,
          });
          if (saved.status === "saved") {
            shaRef.current = saved.version.sha256;
            lastTextRef.current = text;
            setStatus(null);
            return;
          }
          if (saved.status === "conflict") {
            const read = await files.readWorkspaceTextFile({ workspaceRoot: workspacePath, path });
            if (read.status === "ok") {
              shaRef.current = read.version.sha256;
              lastTextRef.current = read.content;
              const parsed = parseWhiteboardFile(read.content);
              const current = useWhiteboardStore.getState().getBoard(storeParams());
              if (parsed.ok && current) {
                useWhiteboardStore.getState().replaceBoardContent({
                  ...storeParams(),
                  name: current.name,
                  strokes: current.strokes,
                  shapes: parsed.value.shapes,
                  updatedAt: parsed.value.updatedAt,
                  replaceStrokes: false,
                  recordHistory: true,
                });
              }
            }
            return;
          }
          if (saved.status === "refused") setStatus(saved.message);
        } catch (error) {
          logger.warn("[Whiteboard] Could not save the board file", { error: error instanceof Error ? error.message : String(error) });
        } finally {
          writingRef.current = false;
        }
      };
      void run();
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [board, files, workspacePath, boardId, storeParams]);

  // Follow the assistant's edits: the tool writes the same file, so shapes appear within a poll.
  useEffect(() => {
    if (!board) return;
    const interval = window.setInterval(() => {
      if (!hydratedRef.current || writingRef.current) return;
      const path = boardFilePath(workspacePath, boardId);
      void (async () => {
        try {
          const read = await files.readWorkspaceTextFile({ workspaceRoot: workspacePath, path });
          if (read.status !== "ok") return;
          const parsed = parseWhiteboardFile(read.content);
          if (!parsed.ok) return;
          const current = useWhiteboardStore.getState().getBoard(storeParams());
          if (!current) return;
          if (parsed.value.updatedAt > current.updatedAt && JSON.stringify(parsed.value.shapes) !== JSON.stringify(current.shapes)) {
            shaRef.current = read.version.sha256;
            lastTextRef.current = read.content;
            useWhiteboardStore.getState().replaceBoardContent({
              ...storeParams(),
              name: current.name,
              strokes: current.strokes,
              shapes: parsed.value.shapes,
              updatedAt: parsed.value.updatedAt,
              replaceStrokes: false,
              recordHistory: true,
            });
          }
        } catch {
          // A board file that is briefly missing or half-written is retried on the next poll.
        }
      })();
    }, POLL_MS);
    return () => window.clearInterval(interval);
  }, [board?.id, boardId, files, storeParams, workspacePath]);

  useEffect(() => {
    if (!editingShape) return;
    setEditingText(editingShape.kind === "text" || editingShape.kind === "note" ? editingShape.text : "");
    const timer = window.setTimeout(() => {
      editorRef.current?.focus();
      editorRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [editingId, editingShape]);

  const getCanvasPoint = useCallback(
    (event: { clientX: number; clientY: number }): WhiteboardPoint | null => {
      const canvas = canvasRef.current;
      if (!canvas || !board) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: Math.min(board.width, Math.max(0, ((event.clientX - rect.left) / rect.width) * board.width)),
        y: Math.min(board.height, Math.max(0, ((event.clientY - rect.top) / rect.height) * board.height)),
      };
    },
    [board],
  );

  const commitEditing = useCallback(() => {
    if (!editingId) return;
    const shape = board?.shapes.find((entry) => entry.id === editingId);
    if (!shape) {
      setEditingId(null);
      return;
    }
    const text = editingText.replace(/\s+$/u, "");
    if (!text) {
      useWhiteboardStore.getState().removeShape({ ...storeParams(), shapeId: editingId });
    } else {
      useWhiteboardStore.getState().updateShape({ ...storeParams(), shapeId: editingId, changes: { text } as Partial<Omit<BoardShape, "id" | "kind">> });
    }
    setEditingId(null);
  }, [board?.shapes, editingId, editingText, storeParams]);

  const commitShape = useCallback(
    (shape: BoardShape, select = true) => {
      const result = useWhiteboardStore.getState().applyOperations({ ...storeParams(), operations: [{ op: "addShape", shape }] });
      if (!result.ok) {
        setStatus(result.problem ?? "That shape is not valid.");
        return;
      }
      if (select) setSelectedId(shape.id);
      if (shape.kind === "text" || shape.kind === "note") setEditingId(shape.id);
    },
    [storeParams],
  );

  const handlePointerDown: PointerEventHandler<HTMLCanvasElement> = useCallback(
    (event) => {
      if (!board || event.button !== 0) return;
      if (menuOpen) setMenuOpen(false);
      if (helpOpen) setHelpOpen(false);
      const point = getCanvasPoint(event);
      if (!point) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      activePointerRef.current = event.pointerId;

      if (tool === "hand") {
        const viewport = viewportRef.current;
        dragRef.current = { mode: "pan", startX: event.clientX, startY: event.clientY, scrollLeft: viewport?.scrollLeft ?? 0, scrollTop: viewport?.scrollTop ?? 0 };
        return;
      }
      if (tool === "select") {
        const hit = hitTestShape(board.shapes, point);
        setSelectedId(hit?.id ?? null);
        setPointEdit(false);
        if (hit) {
          if ((hit.kind === "line" || hit.kind === "arrow") && event.metaKey) {
            const startHandle = endpointHandles(hit)[0]!;
            const which = Math.hypot(point.x - startHandle.x, point.y - startHandle.y) < 18 ? 1 : 2;
            dragRef.current = { mode: "endpoint", shape: hit, which: which as 1 | 2 };
            setPointEdit(true);
          } else {
            dragRef.current = { mode: "move", shape: hit, start: point };
          }
        }
        return;
      }
      if (tool === "pen" || tool === "eraser") {
        draftStrokeRef.current = createWhiteboardStroke({
          color: values.color,
          points: [point],
          tool,
          width: tool === "eraser" ? Math.max(14, values.strokeWidth * 3) : values.strokeWidth,
          dash: values.dash,
          opacity: values.opacity,
          sloppiness: values.sloppiness,
        });
        renderCanvas();
        return;
      }
      if (tool === "text") {
        const shape = makeTextShape(point, values);
        activePointerRef.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
        commitShape(shape);
        return;
      }
      const shape = makeShape(tool, point, point, values);
      if (!shape) return;
      dragRef.current = { mode: "create", start: point, shape };
      setDraftShape(shape);
    },
    [board, commitShape, getCanvasPoint, helpOpen, menuOpen, renderCanvas, tool, values],
  );

  const handlePointerMove: PointerEventHandler<HTMLCanvasElement> = useCallback(
    (event) => {
      if (!board || activePointerRef.current !== event.pointerId) return;
      const point = getCanvasPoint(event);
      if (!point) return;
      const drag = dragRef.current;
      if (drag?.mode === "pan") {
        const viewport = viewportRef.current;
        if (viewport) {
          viewport.scrollLeft = drag.scrollLeft - (event.clientX - drag.startX);
          viewport.scrollTop = drag.scrollTop - (event.clientY - drag.startY);
        }
        return;
      }
      if (drag?.mode === "move") {
        const dx = point.x - drag.start.x;
        const dy = point.y - drag.start.y;
        setDragPreview(moveBoardShape(drag.shape, dx, dy));
        return;
      }
      if (drag?.mode === "endpoint") {
        const shape = drag.shape;
        const next =
          drag.which === 1
            ? { ...shape, x: point.x, y: point.y }
            : { ...shape, x2: point.x, y2: point.y };
        setDragPreview(next as BoardShape);
        return;
      }
      if (drag?.mode === "create") {
        const shape = makeShape(tool, drag.start, point, values);
        if (shape) setDraftShape(shape);
        return;
      }
      if (draftStrokeRef.current) {
        draftStrokeRef.current = { ...draftStrokeRef.current, points: [...draftStrokeRef.current.points, point] };
        renderCanvas();
      }
    },
    [board, getCanvasPoint, renderCanvas, tool, values],
  );

  const finishPointer = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (activePointerRef.current !== event.pointerId) return;
      const drag = dragRef.current;
      const stroke = draftStrokeRef.current;
      dragRef.current = null;
      draftStrokeRef.current = null;
      activePointerRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      setDragPreview(null);
      setDraftShape(null);
      if (stroke && stroke.points.length > 0) {
        useWhiteboardStore.getState().addStroke({ ...storeParams(), stroke });
        return;
      }
      if (!drag) return;
      const point = getCanvasPoint(event);
      if (drag.mode === "create" && point) {
        const shape = makeShape(tool, drag.start, point, values);
        if (shape && (shape.kind === "line" || shape.kind === "arrow") && Math.hypot(shape.x2 - shape.x, shape.y2 - shape.y) < 8) return;
        if (shape) commitShape(shape);
      } else if (drag.mode === "move" && point) {
        const dx = point.x - drag.start.x;
        const dy = point.y - drag.start.y;
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) useWhiteboardStore.getState().moveShape({ ...storeParams(), shapeId: drag.shape.id, dx, dy });
      } else if (drag.mode === "endpoint" && point) {
        const changes = drag.which === 1 ? { x: point.x, y: point.y } : { x2: point.x, y2: point.y };
        useWhiteboardStore.getState().updateShape({ ...storeParams(), shapeId: drag.shape.id, changes: changes as Partial<Omit<BoardShape, "id" | "kind">> });
      }
    },
    [commitShape, getCanvasPoint, storeParams, tool, values],
  );

  const updateStyle = useCallback(
    (patch: Partial<WhiteboardStyleValues>) => {
      setValues((current) => ({ ...current, ...patch }));
      if (!selected) return;
      const next = { ...values, ...patch };
      useWhiteboardStore.getState().styleShape({
        ...storeParams(),
        shapeId: selected.id,
        style: {
          stroke: next.color,
          strokeWidth: next.strokeWidth,
          dash: next.dash,
          opacity: next.opacity,
          sloppiness: next.sloppiness,
          fill: selected.kind === "text" ? next.color : undefined,
        },
      });
      if (selected.kind === "line" || selected.kind === "arrow") {
        useWhiteboardStore.getState().updateShape({
          ...storeParams(),
          shapeId: selected.id,
          changes: { arrowType: next.arrowType, arrowhead: next.arrowhead } as Partial<Omit<BoardShape, "id" | "kind">>,
        });
      }
    },
    [selected, storeParams, values],
  );

  const changeTool = useCallback((next: PaneTool) => {
    setTool(next);
    setPointEdit(false);
    setDraftShape(null);
    if (next !== "select") setSelectedId(null);
  }, []);

  const saveBytes = useCallback(
    async (bytes: Uint8Array, name: string, kind: string) => {
      if (!platform?.saveFile) {
        toast(`${kind} export is not available in this app.`);
        return;
      }
      try {
        const copy = new Uint8Array(bytes);
        const result = await platform.saveFile({ data: copy.buffer as ArrayBuffer, suggestedName: name });
        if (result.canceled) return;
        if (!result.success) throw new Error(result.error ?? "The file could not be saved.");
        toast(`Saved ${kind} to ${result.path ?? name}`);
      } catch (error) {
        toast(`${kind} export failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [platform],
  );

  const exportPng = useCallback(async () => {
    if (!board) return;
    const current = useWhiteboardStore.getState().getBoard(storeParams());
    if (!current) return;
    await saveBytes(whiteboardPngBytes(current), `${current.name}.png`, "PNG");
  }, [board, saveBytes, storeParams]);

  const exportSvg = useCallback(async () => {
    const current = useWhiteboardStore.getState().getBoard(storeParams());
    if (!current) return;
    await saveBytes(new TextEncoder().encode(whiteboardToSvg(current, current.shapes)), `${current.name}.svg`, "SVG");
  }, [saveBytes, storeParams]);

  const exportFile = useCallback(async () => {
    const current = useWhiteboardStore.getState().getBoard(storeParams());
    if (!current) return;
    await saveBytes(new TextEncoder().encode(boardToFile(current, current.shapes)), `${current.name}.orvlet-whiteboard`, "editable board");
  }, [saveBytes, storeParams]);

  const openFile = useCallback(async () => {
    try {
      const path = await platform?.selectFile();
      if (!path) return;
      const text = await readLocalFileText(files, path, MAX_BOARD_FILE_BYTES);
      const parsed = parseWhiteboardFile(text);
      if (!parsed.ok) {
        toast(parsed.problem);
        return;
      }
      useWhiteboardStore.getState().replaceBoardContent({
        ...storeParams(),
        name: parsed.value.name,
        strokes: parsed.value.strokes,
        shapes: parsed.value.shapes,
        updatedAt: parsed.value.updatedAt,
        replaceStrokes: true,
        recordHistory: true,
      });
      setNameDraft(parsed.value.name);
      setSelectedId(null);
      toast(`Opened ${parsed.value.name}`);
    } catch (error) {
      toast(`Could not open that board: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [files, platform, storeParams]);

  const present = useCallback(() => {
    setPresenting((current) => !current);
    if (typeof document === "undefined") return;
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else {
      void document.exitFullscreen?.().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    const onChange = () => setPresenting(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      setZoom((current) => clampZoom(current - Math.sign(event.deltaY) * 0.12));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLocaleLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) useWhiteboardStore.getState().redo(storeParams());
        else useWhiteboardStore.getState().undo(storeParams());
        return;
      }
      if (meta && event.key === "Enter" && selected && (selected.kind === "line" || selected.kind === "arrow")) {
        event.preventDefault();
        setPointEdit(true);
        return;
      }
      if (meta) return;
      const key = event.key.toLocaleLowerCase();
      const shortcut = (Object.entries(TOOL_SHORTCUTS) as Array<[PaneTool, string]>).find(([, value]) => value.toLocaleLowerCase() === key);
      if (shortcut) {
        event.preventDefault();
        changeTool(shortcut[0]);
        return;
      }
      if (key === "delete" || key === "backspace") {
        if (!selectedId) return;
        event.preventDefault();
        useWhiteboardStore.getState().removeShape({ ...storeParams(), shapeId: selectedId });
        setSelectedId(null);
        return;
      }
      if (key === "escape") {
        setMenuOpen(false);
        setHelpOpen(false);
        setSelectedId(null);
        setPointEdit(false);
        return;
      }
      if ((key === "+" || key === "=") && !meta) {
        setZoom((current) => clampZoom(current + ZOOM_STEP));
        return;
      }
      if (key === "-" && !meta) {
        setZoom((current) => clampZoom(current - ZOOM_STEP));
        return;
      }
      if (selectedId && ["arrowleft", "arrowright", "arrowup", "arrowdown"].includes(key)) {
        event.preventDefault();
        const amount = event.shiftKey ? 10 : 1;
        const dx = key === "arrowleft" ? -amount : key === "arrowright" ? amount : 0;
        const dy = key === "arrowup" ? -amount : key === "arrowdown" ? amount : 0;
        useWhiteboardStore.getState().moveShape({ ...storeParams(), shapeId: selectedId, dx, dy });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changeTool, selected, selectedId, storeParams]);

  if (!board) {
    return (
      <div className="flex h-full items-center justify-center bg-background px-4 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "whiteboard.missing" })}
      </div>
    );
  }

  const shapeKind = selected?.kind ?? (tool === "rect" ? "rect" : tool === "diamond" ? "diamond" : tool === "ellipse" ? "ellipse" : tool === "arrow" ? "arrow" : tool === "line" ? "line" : tool === "text" ? "text" : tool === "note" ? "note" : tool === "frame" ? "frame" : tool === "pen" || tool === "eraser" ? "pen" : null);
  const isArrow = shapeKind === "line" || shapeKind === "arrow";
  const isText = shapeKind === "text";
  const isDrawing = shapeKind !== null;
  const sections = {
    stroke: isDrawing,
    width: isDrawing && !isText,
    dash: isDrawing && !isText,
    sloppiness: isDrawing && !isText,
    arrow: isArrow,
    opacity: isDrawing,
    layers: Boolean(selected),
  };
  const hasSelection = Boolean(selected);
  const canUndo = board.history.length > 0;
  const canRedo = board.future.length > 0;
  const addToChatLabel = intl.formatMessage({ id: "whiteboard.addToChat" });

  return (
    <div
      className={cn("@container/whiteboard relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground", presenting && "bg-black")}
      data-testid="whiteboard-pane"
      data-workspace-key={workspaceKey}
    >
      <div
        ref={viewportRef}
        className="relative min-h-0 flex-1 overflow-auto overscroll-contain"
        data-testid="whiteboard-viewport"
        style={{
          backgroundColor: presenting ? "#000000" : "var(--color-background)",
          backgroundImage: presenting
            ? undefined
            : "radial-gradient(color-mix(in oklab, var(--color-foreground) 18%, transparent) 1px, transparent 1px)",
          backgroundSize: "20px 20px",
        }}
      >
        <div className="flex min-h-full min-w-full items-center justify-center p-2">
          <div ref={sceneRef} className="relative shrink-0" style={{ width: board.width * displayScale, height: board.height * displayScale }}>
            <canvas
              ref={canvasRef}
              className={cn(
                "block touch-none",
                (board.shapes.length > 0 || board.strokes.length > 0 || Boolean(draftShape)) && "rounded-lg border border-border/60",
                tool === "hand" ? "cursor-grab active:cursor-grabbing" : tool === "select" ? "cursor-default" : "cursor-crosshair",
              )}
              style={{ width: board.width * displayScale, height: board.height * displayScale }}
              tabIndex={0}
              data-testid="whiteboard-canvas"
              aria-label={intl.formatMessage({ id: "whiteboard.canvasLabel" })}
              aria-describedby="whiteboard-canvas-help"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={finishPointer}
              onPointerCancel={finishPointer}
              onLostPointerCapture={finishPointer}
              onDoubleClick={(event) => {
                if (!event.metaKey || !selected || (selected.kind !== "line" && selected.kind !== "arrow")) return;
                event.preventDefault();
                setPointEdit(true);
              }}
            />
            {board.shapes.length === 0 && board.strokes.length === 0 && !draftShape && !presenting ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center select-none">
                <p className="text-ui-sm text-foreground-subtlest">
                  Drag to draw, or choose a tool above
                </p>
              </div>
            ) : null}
            <p id="whiteboard-canvas-help" className="sr-only">
              Use the toolbar or keyboard shortcuts to draw. Select a shape with V, move it with the arrow keys, and press Delete to remove it. The board is saved in the project.
            </p>
            {editingShape && (editingShape.kind === "text" || editingShape.kind === "note") ? (
              <div className="pointer-events-none absolute left-0 top-0" style={{ width: board.width, height: board.height, transform: `scale(${displayScale})`, transformOrigin: "top left" }}>
                <textarea
                  ref={editorRef}
                  value={editingText}
                  aria-label={editingShape.kind === "note" ? "Note text" : "Text"}
                  data-testid="whiteboard-text-editor"
                  maxLength={500}
                  onChange={(event) => setEditingText(event.target.value)}
                  onBlur={commitEditing}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setEditingId(null);
                    } else if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      commitEditing();
                    }
                  }}
                  className={cn(
                    "pointer-events-auto absolute resize-none rounded-sm border border-ring bg-popover/90 p-1 text-foreground outline-none",
                    editingShape.kind === "note" && "border-transparent bg-transparent text-[#1e1e1e]",
                  )}
                  style={{
                    left: editingShape.x + (editingShape.kind === "note" ? 6 : 0),
                    top: editingShape.kind === "note" ? editingShape.y + 6 : editingShape.y - editingShape.size * 1.05,
                    width: editingShape.kind === "note" ? editingShape.width - 12 : Math.max(220, shapeBounds(editingShape).width + 40),
                    height: editingShape.kind === "note" ? editingShape.height - 12 : Math.max(48, editingShape.size * 2.4),
                    fontFamily: TEXT_FONT_STACK,
                    fontSize: editingShape.kind === "note" ? 18 : editingShape.size,
                    lineHeight: 1.2,
                  }}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {!presenting ? (
        <>
          <WhiteboardToolbar
            tool={tool}
            onTool={changeTool}
            menuOpen={menuOpen}
            onMenu={() => setMenuOpen((current) => !current)}
            styleOpen={styleOpen}
            onToggleStyle={() => setStyleOpen((current) => !current)}
          />
          {!styleOpen && selected && (selected.kind === "line" || selected.kind === "arrow") ? <WhiteboardHint /> : null}
          {styleOpen ? (
            <WhiteboardStylePanel
              values={values}
              onChange={(patch) => updateStyle(patch)}
              sections={sections}
              hasSelection={hasSelection}
              onLayer={(direction) => {
                if (!selectedId) return;
                useWhiteboardStore.getState().reorderShape({ ...storeParams(), shapeId: selectedId, direction });
              }}
              onClose={() => setStyleOpen(false)}
            />
          ) : null}
          <WhiteboardMenu
            open={menuOpen}
            boardName={nameDraft}
            onRename={(name) => {
              setNameDraft(name);
              useWhiteboardStore.getState().renameBoard({ ...storeParams(), name });
            }}
            onExportPng={() => void exportPng()}
            onExportSvg={() => void exportSvg()}
            onExportFile={() => void exportFile()}
            onOpenFile={() => void openFile()}
            onClear={() => {
              useWhiteboardStore.getState().clearBoard(storeParams());
              setSelectedId(null);
            }}
            onClose={() => setMenuOpen(false)}
          />
          <WhiteboardBottomBar
            zoom={zoom}
            onZoom={(delta) => setZoom((current) => (delta === 1 - current ? 1 : clampZoom(current + delta)))}
            canUndo={canUndo}
            canRedo={canRedo}
            onUndo={() => useWhiteboardStore.getState().undo(storeParams())}
            onRedo={() => useWhiteboardStore.getState().redo(storeParams())}
            onComment={() => dispatchWhiteboardAddToChat({ boardId, workspaceIdentity, workspacePath })}
            onPresent={present}
            onHelp={() => setHelpOpen(true)}
          />
          <WhiteboardHelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
          {status ? (
            <p role="status" className="absolute bottom-16 left-1/2 z-30 -translate-x-1/2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1 text-ui-sm text-destructive">
              {status}
            </p>
          ) : null}
        </>
      ) : (
        <button type="button" className="absolute bottom-3 left-1/2 z-30 -translate-x-1/2 rounded-lg border border-border bg-popover/90 px-4 py-1.5 text-ui-xs text-foreground shadow-md" onClick={present}>
          Exit presentation
        </button>
      )}
      <span className="sr-only" aria-live="polite">{addToChatLabel}</span>
    </div>
  );
}
