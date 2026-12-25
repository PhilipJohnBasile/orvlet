// ============================================================
// Whiteboard Tool Handler - the agent edits the drawn board in the pane
// ============================================================
// Evidence for parity ledger row 2370 (specs/whiteboard-shared-board.md). Reads and writes the
// board files the pane stores under `.orvlet/whiteboards`; shape operations are atomic and the
// user's pen and eraser strokes are never changed.
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  WHITEBOARD_TOOL_NAME,
  WhiteboardInputSchema,
  WhiteboardOutputJsonSchema,
  WhiteboardOutputSchema,
  type WhiteboardInput,
  type WhiteboardOutput,
} from "@orvlet/contracts";
import {
  MAX_BOARD_FILE_BYTES,
  WHITEBOARD_BOARD_DIRECTORY,
  WHITEBOARD_FILE_SUFFIX,
  applyBoardOperations,
  boardToFile,
  parseWhiteboardFile,
  whiteboardFileStem,
  type BoardFile,
  type BoardOperation,
} from "@orvlet/shared/whiteboard-board";
import { COMPACT_WHITEBOARD_DESCRIPTION, COMPACT_WHITEBOARD_INPUT_SCHEMA } from "../prompt-profile-compact.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const WHITEBOARD_MAX_LISTED = 50;

// The advertised schema is the hand-sized flattened shape in every profile
// (specs/provider-neutral-models.md, "Prompt size"); WhiteboardInputSchema stays authoritative.

interface BoardOnDisk {
  file: BoardFile;
  path: string;
}

const relativePath = (stem: string) => `${WHITEBOARD_BOARD_DIRECTORY}/${stem}${WHITEBOARD_FILE_SUFFIX}`;

function summary(entry: BoardOnDisk): NonNullable<WhiteboardOutput["board"]> {
  return {
    id: entry.file.id,
    name: entry.file.name,
    path: relativePath(basename(entry.path).replace(WHITEBOARD_FILE_SUFFIX, "")),
    strokes: entry.file.strokes.length,
    shapes: entry.file.shapes.length,
    updatedAt: Math.round(entry.file.updatedAt),
  };
}

async function listBoards(workspaceRoot: string): Promise<BoardOnDisk[]> {
  const directory = join(workspaceRoot, WHITEBOARD_BOARD_DIRECTORY);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const boards: BoardOnDisk[] = [];
  for (const name of names) {
    if (!name.endsWith(WHITEBOARD_FILE_SUFFIX)) continue;
    const path = join(directory, name);
    try {
      const text = await readFile(path, "utf8");
      if (text.length > MAX_BOARD_FILE_BYTES) continue;
      const parsed = parseWhiteboardFile(text);
      if (parsed.ok) boards.push({ file: parsed.value, path });
    } catch {
      // An unreadable or half-written board is simply not listed; the pane owns its own file.
    }
    if (boards.length >= WHITEBOARD_MAX_LISTED * 4) break;
  }
  return boards.sort((left, right) => right.file.updatedAt - left.file.updatedAt).slice(0, WHITEBOARD_MAX_LISTED);
}

function findBoard(boards: readonly BoardOnDisk[], key: string): { ok: true; board: BoardOnDisk } | { ok: false; message: string } {
  const trimmed = key.trim();
  const exact = boards.find((entry) => entry.file.id === trimmed);
  if (exact) return { ok: true, board: exact };
  const stem = boards.find((entry) => whiteboardFileStem(entry.file.id) === trimmed || basename(entry.path).replace(WHITEBOARD_FILE_SUFFIX, "") === trimmed);
  if (stem) return { ok: true, board: stem };
  const byName = boards.filter((entry) => entry.file.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase());
  if (byName.length === 1) return { ok: true, board: byName[0]! };
  if (byName.length > 1) return { ok: false, message: `More than one board is named ${trimmed}; use its id.` };
  return { ok: false, message: `There is no whiteboard named ${trimmed} in this project.` };
}

async function writeBoard(entry: BoardOnDisk, text: string): Promise<void> {
  const temporary = join(dirname(entry.path), `.${basename(entry.path)}.orvlet-${process.pid}-${Date.now()}.tmp`);
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    await rename(temporary, entry.path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

const whiteboardHandler: ToolHandler = async (input, context) => {
  const parsed = WhiteboardInputSchema.parse(input) as WhiteboardInput;
  const workspaceRoot = context.workspaceRoot;
  if (!workspaceRoot) {
    return WhiteboardOutputSchema.parse({
      status: "refused",
      message: "This session has no project folder to read whiteboards from.",
    } satisfies WhiteboardOutput);
  }

  const boards = await listBoards(workspaceRoot);
  if (parsed.action === "list") {
    return WhiteboardOutputSchema.parse({
      status: "listed",
      boards: boards.map((entry) => summary(entry)),
      ...(boards.length === 0 ? { message: "There are no whiteboards in this project yet." } : {}),
    } satisfies WhiteboardOutput);
  }

  const found = findBoard(boards, parsed.board ?? "");
  if (!found.ok) {
    return WhiteboardOutputSchema.parse({ status: "missing", message: found.message } satisfies WhiteboardOutput);
  }

  if (parsed.action === "read") {
    return WhiteboardOutputSchema.parse({
      status: "read",
      board: summary(found.board),
      shapes: found.board.file.shapes as unknown as NonNullable<WhiteboardOutput["shapes"]>,
      strokes: found.board.file.strokes.length,
    } satisfies WhiteboardOutput);
  }

  const applied = applyBoardOperations(
    found.board.file.shapes,
    (parsed.operations ?? []) as unknown as BoardOperation[],
    found.board.file.width,
    found.board.file.height,
  );
  if (!applied.ok) {
    return WhiteboardOutputSchema.parse({
      status: "refused",
      board: summary(found.board),
      message: applied.problem,
    } satisfies WhiteboardOutput);
  }
  const updated = { ...found.board.file, shapes: applied.value, updatedAt: Date.now() };
  await writeBoard(found.board, boardToFile(updated, updated.shapes));
  const saved = summary({ ...found.board, file: updated });
  return WhiteboardOutputSchema.parse({
    status: "applied",
    board: saved,
    shapes: updated.shapes as unknown as NonNullable<WhiteboardOutput["shapes"]>,
    strokes: updated.strokes.length,
  } satisfies WhiteboardOutput);
};

export const whiteboardToolEntry: ToolEntry = {
  capability: "Edit the whiteboard the user and the agent share",
  metadata: {
    name: WHITEBOARD_TOOL_NAME,
    description: COMPACT_WHITEBOARD_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    sideEffectScope: "workspace",
    riskLevel: "low",
    needsApproval: true,
  },
  inputSchema: COMPACT_WHITEBOARD_INPUT_SCHEMA as unknown as ToolEntry["inputSchema"],
  outputSchema: WhiteboardOutputJsonSchema,
  handler: whiteboardHandler,
  formatModelContent: (output) => {
    const parsed = WhiteboardOutputSchema.safeParse(output);
    if (!parsed.success) return "The Whiteboard tool returned an invalid result.";
    const data = parsed.data;
    if (data.status === "listed") {
      const lines = data.message ? [data.message] : ["Whiteboards:"];
      for (const board of data.boards ?? []) lines.push(`- ${board.name} (id ${board.id}, ${board.shapes} shapes, ${board.strokes} strokes)`);
      return lines.join("\n");
    }
    if (data.status !== "applied" && data.status !== "read") {
      return `${data.status === "missing" ? "Not found" : "Refused"}: ${data.message ?? "The whiteboard request failed."}`;
    }
    const board = data.board;
    const lines = [
      data.status === "applied" ? `Applied to ${board?.name ?? "the whiteboard"}.` : `Board ${board?.name ?? ""}: ${board?.shapes ?? 0} shapes, ${board?.strokes ?? 0} strokes.`,
    ];
    for (const shape of data.shapes ?? []) {
      lines.push(`- ${shape.id} ${shape.kind}${shape.text ? `: ${shape.text}` : ""}`);
    }
    return lines.join("\n");
  },
  permission: {
    permission: "edit",
    reason: "Whiteboard changes the shared drawn board inside this project",
    riskLevel: "low",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 65536,
    maxModelBytes: 32768,
    strategy: "truncate",
  },
  timeout: {
    kind: "timed",
    defaultMs: 15_000,
    maxMs: 15_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Whiteboard was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
