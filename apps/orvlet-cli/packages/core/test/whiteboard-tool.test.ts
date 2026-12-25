// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/whiteboard-tool.test.ts
// Parity ledger row 2370 (the user and the assistant edit one drawn board, specs/whiteboard-shared-board.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WHITEBOARD_TOOL_NAME } from "@orvlet/contracts";
import { boardToFile, parseWhiteboardFile, type BoardFile } from "@orvlet/shared/whiteboard-board";
import { builtInTools } from "../src/tool/handlers/index.js";
import { whiteboardToolEntry } from "../src/tool/handlers/whiteboard.js";

function boardFile(name: string, shapes = 0): BoardFile {
  return {
    format: "orvlet-whiteboard",
    version: 1,
    id: `whiteboard:${name.replace(/\s+/gu, "-").toLocaleLowerCase()}`,
    name,
    width: 1280,
    height: 800,
    strokes: [
      { id: "s1", tool: "pen", color: "#f8fafc", width: 4, points: [{ x: 10, y: 10 }, { x: 60, y: 40 }] },
    ],
    shapes: Array.from({ length: shapes }, (_, index) => ({
      id: `r${index + 1}`,
      kind: "rect" as const,
      x: 100 + index * 20,
      y: 100,
      width: 100,
      height: 60,
      stroke: "#f8fafc",
      strokeWidth: 3,
    })),
    updatedAt: Date.now(),
  };
}

const stem = (name: string) => name.replace(/\s+/gu, "-").toLocaleLowerCase();

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-whiteboard-"));
  const directory = join(root, ".orvlet", "whiteboards");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${stem("Whiteboard 1")}.orvlet-whiteboard`), boardToFile(boardFile("Whiteboard 1", 1), boardFile("Whiteboard 1", 1).shapes));
  await writeFile(join(directory, `${stem("Whiteboard 2")}.orvlet-whiteboard`), boardToFile(boardFile("Whiteboard 2"), []));
  await writeFile(join(directory, "broken.orvlet-whiteboard"), "{");
  await writeFile(join(directory, "notes.txt"), "not a board");
  return root;
}

const run = (input: unknown, root: string | undefined) => whiteboardToolEntry.handler(input, { workspaceRoot: root } as never);

test("Whiteboard is a registered, approval-gated built-in tool", () => {
  assert.equal(WHITEBOARD_TOOL_NAME, "Whiteboard");
  assert.equal(whiteboardToolEntry.metadata.name, "Whiteboard");
  assert.equal(whiteboardToolEntry.metadata.readOnly, false);
  assert.equal(whiteboardToolEntry.metadata.needsApproval, true);
  assert.ok(builtInTools.some((tool) => tool.metadata.name === "Whiteboard"));
});

test("list names the readable boards and skips broken or foreign files", async () => {
  const root = await workspace();
  try {
    const listed = (await run({ action: "list" }, root)) as { status: string; boards: Array<{ name: string; path: string; shapes: number }> };
    assert.equal(listed.status, "listed");
    assert.deepEqual(listed.boards.map((entry) => entry.name).sort(), ["Whiteboard 1", "Whiteboard 2"]);
    assert.ok(listed.boards.every((entry) => entry.path.startsWith(".orvlet/whiteboards/") && entry.path.endsWith(".orvlet-whiteboard")));
    assert.ok(((await run({ action: "list" }, undefined)) as { status: string }).status === "refused");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("apply adds, updates, layers and removes shapes without touching the strokes", async () => {
  const root = await workspace();
  try {
    const file = join(root, ".orvlet", "whiteboards", `${stem("Whiteboard 1")}.orvlet-whiteboard`);
    const before = parseWhiteboardFile(await readFile(file, "utf8"));
    assert.ok(before.ok);
    const applied = (await run(
      {
        action: "apply",
        board: "Whiteboard 1",
        operations: [
          { op: "addShape", shape: { id: "diamond-1", kind: "diamond", x: 200, y: 200, width: 160, height: 90, stroke: "#ef4444", strokeWidth: 3, dash: "dashed" } },
          { op: "addShape", shape: { id: "arrow-1", kind: "arrow", x: 400, y: 240, x2: 560, y2: 320, stroke: "#60a5fa", strokeWidth: 4, arrowhead: "arrow" } },
          { op: "updateShape", id: "r1", changes: { strokeWidth: 8, opacity: 0.6 } },
        ],
      },
      root,
    )) as { status: string; board: { shapes: number }; shapes: Array<{ id: string }> };
    assert.equal(applied.status, "applied");
    assert.equal(applied.shapes.length, 3);
    const after = parseWhiteboardFile(await readFile(file, "utf8"));
    assert.ok(after.ok);
    assert.equal(after.value.strokes.length, before.value.strokes.length);
    assert.deepEqual(after.value.strokes, before.value.strokes);
    assert.equal(after.value.shapes.find((shape) => shape.id === "r1")?.strokeWidth, 8);

    const removed = (await run({ action: "apply", board: "Whiteboard 1", operations: [{ op: "removeShape", id: "arrow-1" }] }, root)) as {
      status: string;
      shapes: Array<{ id: string }>;
    };
    assert.equal(removed.status, "applied");
    assert.deepEqual(removed.shapes.map((shape) => shape.id), ["r1", "diamond-1"]);

    const cleared = (await run({ action: "apply", board: "Whiteboard 1", operations: [{ op: "clearShapes" }] }, root)) as {
      status: string;
      shapes: unknown[];
    };
    assert.equal(cleared.status, "applied");
    assert.deepEqual(cleared.shapes, []);
    const final = parseWhiteboardFile(await readFile(file, "utf8"));
    assert.ok(final.ok);
    assert.deepEqual(final.value.strokes, before.value.strokes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an invalid operation rejects the whole list and leaves the file unchanged", async () => {
  const root = await workspace();
  try {
    const file = join(root, ".orvlet", "whiteboards", `${stem("Whiteboard 1")}.orvlet-whiteboard`);
    const original = await readFile(file, "utf8");
    const refused = (await run(
      {
        action: "apply",
        board: "Whiteboard 1",
        operations: [
          { op: "addShape", shape: { id: "ok", kind: "ellipse", x: 200, y: 200, width: 80, height: 80, stroke: "#22c55e", strokeWidth: 3 } },
          { op: "removeShape", id: "nope" },
        ],
      },
      root,
    )) as { status: string; message?: string };
    assert.equal(refused.status, "refused");
    assert.match(refused.message ?? "", /Operation 2 \(removeShape\)/u);
    assert.equal(await readFile(file, "utf8"), original);

    const outside = (await run(
      { action: "apply", board: "Whiteboard 1", operations: [{ op: "addShape", shape: { id: "far", kind: "rect", x: 5000, y: 10, width: 20, height: 20, stroke: "#fff", strokeWidth: 2 } }] },
      root,
    )) as { status: string; message?: string };
    assert.equal(outside.status, "refused");
    assert.match(outside.message ?? "", /inside the 1280 by 800 canvas/u);
    assert.equal(await readFile(file, "utf8"), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read returns the shapes and ids needed for a later update", async () => {
  const root = await workspace();
  try {
    const read = (await run({ action: "read", board: "Whiteboard 1" }, root)) as {
      status: string;
      shapes: Array<{ id: string; kind: string }>;
      strokes: number;
    };
    assert.equal(read.status, "read");
    assert.deepEqual(read.shapes.map((shape) => shape.id), ["r1"]);
    assert.equal(read.strokes, 1);
    assert.equal(((await run({ action: "read", board: "nope" }, root)) as { status: string }).status, "missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
