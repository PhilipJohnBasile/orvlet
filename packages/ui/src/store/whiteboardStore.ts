import { create } from "zustand";
import {
  buildWhiteboardWorkspaceKey,
  createWhiteboardDocument,
  type WhiteboardDocument,
  type WhiteboardSnapshot,
  type WhiteboardStroke,
} from "@/lib/whiteboard.js";
import {
  applyBoardOperations,
  moveBoardShape,
  shapeBounds,
  styleBoardShape,
  type BoardOperation,
  type BoardShape,
  type BoardShapeStyle,
} from "@orvlet/shared/whiteboard-board";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";

const MAX_HISTORY = 100;

interface WhiteboardWorkspaceState {
  boardIds: string[];
  boardsById: Record<string, WhiteboardDocument>;
}

export type WhiteboardLayerDirection = "backward" | "forward" | "back" | "front";

interface BoardParams {
  workspacePath: string;
  workspaceIdentity?: string;
  boardId: string;
}

interface WhiteboardStoreState {
  workspaces: Record<string, WhiteboardWorkspaceState>;
  createBoard: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    defaultNamePrefix: string;
  }) => WhiteboardDocument;
  renameBoard: (params: BoardParams & { name: string }) => void;
  addStroke: (params: BoardParams & { stroke: WhiteboardStroke }) => void;
  applyOperations: (params: BoardParams & { operations: readonly BoardOperation[] }) => { ok: boolean; problem?: string };
  updateShape: (params: BoardParams & { shapeId: string; changes: Partial<Omit<BoardShape, "id" | "kind">> }) => void;
  styleShape: (params: BoardParams & { shapeId: string; style: BoardShapeStyle }) => void;
  moveShape: (params: BoardParams & { shapeId: string; dx: number; dy: number }) => void;
  reorderShape: (params: BoardParams & { shapeId: string; direction: WhiteboardLayerDirection }) => void;
  removeShape: (params: BoardParams & { shapeId: string }) => void;
  undo: (params: BoardParams) => void;
  redo: (params: BoardParams) => void;
  clearBoard: (params: BoardParams) => void;
  /** Replaces the pane's board from a disk file or import; the user's strokes are kept unless `replaceStrokes`. */
  replaceBoardContent: (
    params: BoardParams & {
      name: string;
      strokes: readonly WhiteboardStroke[];
      shapes: readonly BoardShape[];
      updatedAt: number;
      replaceStrokes?: boolean;
      recordHistory?: boolean;
    },
  ) => void;
  getBoard: (params: BoardParams) => WhiteboardDocument | null;
}

function getWorkspaceState(state: WhiteboardStoreState, workspaceKey: string): WhiteboardWorkspaceState {
  return state.workspaces[workspaceKey] ?? { boardIds: [], boardsById: {} };
}

function snapshot(board: WhiteboardDocument): WhiteboardSnapshot {
  return { strokes: board.strokes, shapes: board.shapes };
}

function withSavePoint(board: WhiteboardDocument, next: WhiteboardSnapshot, extra: Partial<WhiteboardDocument> = {}): WhiteboardDocument {
  return {
    ...board,
    ...next,
    ...extra,
    history: [...board.history, snapshot(board)].slice(-MAX_HISTORY),
    future: [],
    updatedAt: Date.now(),
  };
}

function updateBoard(
  state: WhiteboardStoreState,
  params: BoardParams & { updater: (board: WhiteboardDocument) => WhiteboardDocument },
): Pick<WhiteboardStoreState, "workspaces"> {
  const workspaceKey = buildWhiteboardWorkspaceKey(params);
  const workspaceState = getWorkspaceState(state, workspaceKey);
  const board = workspaceState.boardsById[params.boardId];
  if (!board) {
    return { workspaces: state.workspaces };
  }

  return {
    workspaces: {
      ...state.workspaces,
      [workspaceKey]: {
        ...workspaceState,
        boardsById: {
          ...workspaceState.boardsById,
          [params.boardId]: params.updater(board),
        },
      },
    },
  };
}

const sameShape = (left: BoardShape, right: BoardShape) => JSON.stringify(left) === JSON.stringify(right);

export const useWhiteboardStore = create<WhiteboardStoreState>()((set, get) => ({
  workspaces: {},
  createBoard: (params) => {
    const workspaceKey = buildWhiteboardWorkspaceKey(params);
    const workspaceState = getWorkspaceState(get(), workspaceKey);
    const board = createWhiteboardDocument({
      defaultNamePrefix: params.defaultNamePrefix,
      existingNames: workspaceState.boardIds.map((boardId) => workspaceState.boardsById[boardId]?.name ?? ""),
    });

    set((state) => {
      const currentWorkspaceState = getWorkspaceState(state, workspaceKey);
      return {
        workspaces: {
          ...state.workspaces,
          [workspaceKey]: {
            boardIds: [...currentWorkspaceState.boardIds, board.id],
            boardsById: {
              ...currentWorkspaceState.boardsById,
              [board.id]: board,
            },
          },
        },
      };
    });

    return board;
  },
  renameBoard: (params) => {
    const name = params.name.trim();
    if (!name) {
      return;
    }
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => ({ ...board, name, updatedAt: Date.now() }),
      }),
    );
  },
  addStroke: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => withSavePoint(board, { strokes: [...board.strokes, params.stroke], shapes: board.shapes }),
      }),
    );
  },
  applyOperations: (params) => {
    const board = get().getBoard(params);
    if (!board) return { ok: false, problem: "This whiteboard is no longer available." };
    const applied = applyBoardOperations(board.shapes, params.operations, board.width, board.height);
    if (!applied.ok) return { ok: false, problem: applied.problem };
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (current) =>
          applied.value.every((shape, index) => current.shapes[index] && sameShape(shape, current.shapes[index]!))
            ? current
            : withSavePoint(current, { strokes: current.strokes, shapes: applied.value }),
      }),
    );
    return { ok: true };
  },
  updateShape: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const shape = board.shapes.find((entry) => entry.id === params.shapeId);
          if (!shape) return board;
          const next = { ...shape, ...params.changes } as BoardShape;
          const checked = board.shapes.map((entry) => (entry.id === shape.id ? next : entry));
          return withSavePoint(board, { strokes: board.strokes, shapes: checked });
        },
      }),
    );
  },
  styleShape: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const shape = board.shapes.find((entry) => entry.id === params.shapeId);
          if (!shape) return board;
          return withSavePoint(board, {
            strokes: board.strokes,
            shapes: board.shapes.map((entry) => (entry.id === shape.id ? styleBoardShape(entry, params.style) : entry)),
          });
        },
      }),
    );
  },
  moveShape: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const shape = board.shapes.find((entry) => entry.id === params.shapeId);
          if (!shape) return board;
          const moved = moveBoardShape(shape, params.dx, params.dy);
          const movedBounds = shapeBounds(moved);
          const bounds = movedBounds.x < 0 || movedBounds.y < 0 || movedBounds.x + movedBounds.width > board.width || movedBounds.y + movedBounds.height > board.height;
          if (bounds) return board;
          return withSavePoint(board, {
            strokes: board.strokes,
            shapes: board.shapes.map((entry) => (entry.id === shape.id ? moved : entry)),
          });
        },
      }),
    );
  },
  reorderShape: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const index = board.shapes.findIndex((entry) => entry.id === params.shapeId);
          if (index === -1) return board;
          const next = [...board.shapes];
          const [shape] = next.splice(index, 1);
          if (!shape) return board;
          const target =
            params.direction === "back"
              ? 0
              : params.direction === "front"
                ? next.length
                : params.direction === "backward"
                  ? Math.max(0, index - 1)
                  : Math.min(next.length, index + 1);
          next.splice(target, 0, shape);
          if (next.every((entry, position) => sameShape(entry, board.shapes[position]!))) return board;
          return withSavePoint(board, { strokes: board.strokes, shapes: next });
        },
      }),
    );
  },
  removeShape: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          if (!board.shapes.some((entry) => entry.id === params.shapeId)) return board;
          return withSavePoint(board, {
            strokes: board.strokes,
            shapes: board.shapes.filter((entry) => entry.id !== params.shapeId),
          });
        },
      }),
    );
  },
  undo: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const previous = board.history.at(-1);
          if (!previous) return board;
          return {
            ...board,
            strokes: previous.strokes,
            shapes: previous.shapes,
            history: board.history.slice(0, -1),
            future: [...board.future, snapshot(board)].slice(-MAX_HISTORY),
            updatedAt: Date.now(),
          };
        },
      }),
    );
  },
  redo: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const next = board.future.at(-1);
          if (!next) return board;
          return {
            ...board,
            strokes: next.strokes,
            shapes: next.shapes,
            history: [...board.history, snapshot(board)].slice(-MAX_HISTORY),
            future: board.future.slice(0, -1),
            updatedAt: Date.now(),
          };
        },
      }),
    );
  },
  clearBoard: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) =>
          board.strokes.length === 0 && board.shapes.length === 0
            ? board
            : withSavePoint(board, { strokes: [], shapes: [] }),
      }),
    );
  },
  replaceBoardContent: (params) => {
    set((state) =>
      updateBoard(state, {
        ...params,
        updater: (board) => {
          const next = {
            strokes: params.replaceStrokes === false ? board.strokes : [...params.strokes],
            shapes: [...params.shapes],
          };
          const changed = JSON.stringify(next) !== JSON.stringify(snapshot(board));
          if (!changed && params.name === board.name && params.updatedAt <= board.updatedAt) return board;
          const base =
            params.recordHistory === false
              ? { ...board, ...next, name: params.name, updatedAt: Math.max(board.updatedAt, params.updatedAt) }
              : withSavePoint(board, next, { name: params.name });
          return {
            ...base,
            strokes: next.strokes,
            shapes: next.shapes,
            name: params.name,
            updatedAt: Math.max(base.updatedAt, params.updatedAt),
          };
        },
      }),
    );
  },
  getBoard: (params) => {
    const workspaceKey = buildWhiteboardWorkspaceKey(params);
    return get().workspaces[workspaceKey]?.boardsById[params.boardId] ?? null;
  },
}));

type WhiteboardStoreE2EBridge = typeof useWhiteboardStore;

declare global {
  interface Window {
    __whiteboardStoreE2E?: WhiteboardStoreE2EBridge;
  }
}

if (shouldExposeE2EStoreBridge()) {
  // E2E Diagnostic entrance is required WDIO Open and cannot be reused ORVLET_ENV=test, Avoid product testing environment exposure to a changing global situation store.
  window.__whiteboardStoreE2E = useWhiteboardStore;
}
