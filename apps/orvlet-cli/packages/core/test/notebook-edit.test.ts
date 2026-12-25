// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/notebook-edit.test.ts
// NotebookEdit (specs/patch-and-structural-edit-tools.md, "NotebookEdit"): replace, insert and
// delete by id or index, outputs and metadata kept, read-before-edit and staleness, containment,
// the secret-file prompt, Accept-edits mode, plan mode, registration and the checkpoint shape.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { notebookEditToolEntry } from "../src/tool/handlers/notebook-edit.ts";
import { builtInTools } from "../src/tool/handlers/index.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";
import { getFileMutationCheckpointCandidate } from "../src/runtime/helpers/rewind.ts";
import type { ReadFileStateMap, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

const IMAGE_OUTPUT = { output_type: "display_data", data: { "image/png": "iVBORw0KGgo=" }, metadata: { width: 10 } };

function sampleNotebook(): Record<string, unknown> {
  return {
    cells: [
      { cell_type: "markdown", id: "intro", metadata: { tags: ["title"] }, source: ["# Title\n", "Some text"] },
      {
        cell_type: "code",
        execution_count: 3,
        id: "load",
        metadata: { collapsed: false },
        outputs: [{ output_type: "stream", name: "stdout", text: ["loaded\n"] }],
        source: ["import pandas as pd\n", "df = pd.read_csv('x.csv')"],
      },
      { cell_type: "code", execution_count: 4, id: "plot", metadata: {}, outputs: [IMAGE_OUTPUT], source: "df.plot()" },
    ],
    metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  };
}

async function project(): Promise<{ root: string; nb: string; cleanup: () => Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-notebook-edit-")));
  const nb = join(root, "analysis.ipynb");
  await writeFile(nb, `${JSON.stringify(sampleNotebook(), null, 1)}\n`);
  return { root, nb, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function context(root: string): ToolExecutionContext {
  const readFileState: ReadFileStateMap = new Map();
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

async function readFirst(ctx: ToolExecutionContext, path: string): Promise<void> {
  await readToolEntry.handler({ file_path: path }, ctx);
}

async function edit(ctx: ToolExecutionContext, input: Record<string, unknown>) {
  return (await notebookEditToolEntry.handler(input, ctx)) as Record<string, unknown> | ToolHandlerFailure;
}

function isFailure(value: unknown): value is ToolHandlerFailure {
  return typeof value === "object" && value !== null && (value as { result?: unknown }).result === false;
}

async function load(path: string): Promise<{ cells: Array<Record<string, unknown>>; metadata: unknown; text: string }> {
  const text = await readFile(path, "utf8");
  return { ...(JSON.parse(text) as { cells: Array<Record<string, unknown>>; metadata: unknown }), text };
}

test("NotebookEdit is a registered built-in tool with the edit permission, and Edit points to it", async () => {
  assert.ok(builtInTools.some((entry) => entry.metadata.name === "NotebookEdit"));
  assert.equal(notebookEditToolEntry.permission?.permission, "edit");
  assert.equal(notebookEditToolEntry.permission?.sideEffectScope, "workspace");
  const { root, nb, cleanup } = await project();
  try {
    const ctx = context(root);
    await readFirst(ctx, nb);
    const refused = (await editToolEntry.handler({ file_path: nb, old_string: "Title", new_string: "T" }, ctx)) as ToolHandlerFailure;
    assert.equal(refused.result, false);
    assert.match(refused.message, /Jupyter Notebook.*Edit does not change \.ipynb files/u);
  } finally {
    await cleanup();
  }
});

test("replace by id keeps outputs, metadata and the other cells; clear_outputs clears only that cell", async () => {
  const { root, nb, cleanup } = await project();
  try {
    const ctx = context(root);
    await readFirst(ctx, nb);
    const output = await edit(ctx, { notebook_path: nb, cell_id: "load", new_source: "import polars as pl\ndf = pl.read_csv('x.csv')\n" });
    assert.equal(isFailure(output), false, JSON.stringify(output));
    const after = await load(nb);
    assert.deepEqual(after.cells[1]!.source, ["import polars as pl\n", "df = pl.read_csv('x.csv')\n"]);
    assert.deepEqual(after.cells[1]!.outputs, [{ output_type: "stream", name: "stdout", text: ["loaded\n"] }]);
    assert.equal(after.cells[1]!.execution_count, 3);
    assert.deepEqual(after.cells[1]!.metadata, { collapsed: false });
    assert.deepEqual(after.cells[2]!.outputs, [IMAGE_OUTPUT]);
    assert.deepEqual(after.metadata, sampleNotebook().metadata);
    // Jupyter's one-space indentation and trailing newline are kept.
    assert.match(after.text, /^\{\n "cells"/u);
    assert.ok(after.text.endsWith("}\n"));
    assert.match(notebookEditToolEntry.formatModelContent!(output) as string, /Updated code cell load \(index 1\)/u);

    // A string source stays a string; clear_outputs empties the outputs of that cell only.
    const cleared = await edit(ctx, { notebook_path: nb, cell_id: "plot", new_source: "df.hist()", clear_outputs: true });
    assert.equal(isFailure(cleared), false, JSON.stringify(cleared));
    const again = await load(nb);
    assert.equal(again.cells[2]!.source, "df.hist()");
    assert.deepEqual(again.cells[2]!.outputs, []);
    assert.equal(again.cells[2]!.execution_count, null);
    assert.equal(again.cells[1]!.execution_count, 3);
  } finally {
    await cleanup();
  }
});

test("replace by index changes the cell type; insert and delete work by id and index", async () => {
  const { root, nb, cleanup } = await project();
  try {
    const ctx = context(root);
    await readFirst(ctx, nb);
    assert.equal(isFailure(await edit(ctx, { notebook_path: nb, cell_index: 2, new_source: "Plot notes", cell_type: "markdown" })), false);
    let doc = await load(nb);
    assert.equal(doc.cells[2]!.cell_type, "markdown");
    assert.equal("outputs" in doc.cells[2]!, false);
    assert.equal("execution_count" in doc.cells[2]!, false);

    const inserted = await edit(ctx, { notebook_path: nb, edit_mode: "insert", cell_id: "intro", cell_type: "code", new_source: "print(1)" });
    assert.equal(isFailure(inserted), false, JSON.stringify(inserted));
    doc = await load(nb);
    assert.equal(doc.cells.length, 4);
    assert.equal(doc.cells[1]!.cell_type, "code");
    assert.deepEqual(doc.cells[1]!.outputs, []);
    assert.equal(doc.cells[1]!.execution_count, null);
    assert.match(String(doc.cells[1]!.id), /^[0-9a-f]{8}$/u, "nbformat 4.5 cells get an id");
    assert.equal((inserted as { cellId?: string }).cellId, doc.cells[1]!.id);

    assert.equal(isFailure(await edit(ctx, { notebook_path: nb, edit_mode: "insert", cell_type: "markdown", new_source: "Top" })), false);
    doc = await load(nb);
    assert.deepEqual(doc.cells[0]!.source, ["Top"]);
    assert.equal(isFailure(await edit(ctx, { notebook_path: nb, edit_mode: "insert", cell_index: 5, cell_type: "raw", new_source: "end" })), false);
    doc = await load(nb);
    assert.equal(doc.cells[5]!.cell_type, "raw");

    const deleted = await edit(ctx, { notebook_path: nb, edit_mode: "delete", cell_id: "load" });
    assert.equal(isFailure(deleted), false);
    doc = await load(nb);
    assert.equal(doc.cells.some((cell) => cell.id === "load"), false);
    assert.equal(doc.cells.length, 5);
    // `cell-N` names the cell at index N when no cell has that id.
    assert.equal(isFailure(await edit(ctx, { notebook_path: nb, edit_mode: "delete", cell_id: "cell-0" })), false);
    doc = await load(nb);
    assert.equal(doc.cells[0]!.id, "intro");
  } finally {
    await cleanup();
  }
});

test("bad input fails without writing: unknown cell, missing arguments, not a notebook, invalid JSON", async () => {
  const { root, nb, cleanup } = await project();
  try {
    const ctx = context(root);
    await readFirst(ctx, nb);
    const before = await readFile(nb, "utf8");
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ notebook_path: nb, cell_id: "nope", new_source: "x" }, /No cell with id "nope"/u],
      [{ notebook_path: nb, cell_index: 9, new_source: "x" }, /past the end/u],
      [{ notebook_path: nb, new_source: "x" }, /cell_id or cell_index is required/u],
      [{ notebook_path: nb, cell_id: "load" }, /new_source is required/u],
      [{ notebook_path: nb, edit_mode: "insert", new_source: "x" }, /cell_type is required/u],
      [{ notebook_path: join(root, "notes.txt"), cell_index: 0, new_source: "x" }, /not a Jupyter notebook/u],
      [{ notebook_path: join(root, "missing.ipynb"), cell_index: 0, new_source: "x" }, /does not exist/u],
    ];
    for (const [input, message] of cases) {
      const output = await edit(ctx, input);
      assert.equal(isFailure(output), true, JSON.stringify(input));
      assert.match((output as ToolHandlerFailure).message, message);
    }
    assert.equal(await readFile(nb, "utf8"), before);

    const broken = join(root, "broken.ipynb");
    await writeFile(broken, "{ not json");
    await readFirst(ctx, broken);
    const invalid = await edit(ctx, { notebook_path: broken, cell_index: 0, new_source: "x" });
    assert.match((invalid as ToolHandlerFailure).message, /not valid JSON/u);
  } finally {
    await cleanup();
  }
});

test("the notebook must be read first and unchanged since", async () => {
  const { root, nb, cleanup } = await project();
  try {
    const ctx = context(root);
    const unread = await edit(ctx, { notebook_path: nb, cell_id: "load", new_source: "x" });
    assert.match((unread as ToolHandlerFailure).message, /has not been read yet/u);
    await readFirst(ctx, nb);
    const changed = { ...sampleNotebook(), cells: [] };
    await writeFile(nb, JSON.stringify(changed));
    const future = new Date(Date.now() + 5_000);
    await utimes(nb, future, future);
    const stale = await edit(ctx, { notebook_path: nb, cell_id: "load", new_source: "x" });
    assert.match((stale as ToolHandlerFailure).message, /modified since read/u);
  } finally {
    await cleanup();
  }
});

test("a notebook outside the workspace, directly or through a link, is refused", async () => {
  const { root, cleanup } = await project();
  const other = await realpath(await mkdtemp(join(tmpdir(), "orvlet-notebook-outside-")));
  try {
    const outsideNb = join(other, "x.ipynb");
    await writeFile(outsideNb, JSON.stringify(sampleNotebook()));
    const ctx = context(root);
    await readFirst(ctx, outsideNb);
    const direct = await edit(ctx, { notebook_path: outsideNb, cell_index: 0, new_source: "x" });
    assert.match((direct as ToolHandlerFailure).message, /outside the workspace/u);
    await symlink(outsideNb, join(root, "linked.ipynb"));
    const linked = await edit(ctx, { notebook_path: join(root, "linked.ipynb"), cell_index: 0, new_source: "x" });
    assert.match((linked as ToolHandlerFailure).message, /outside the workspace/u);
    assert.deepEqual(JSON.parse(await readFile(outsideNb, "utf8")), sampleNotebook());
  } finally {
    await cleanup();
    await rm(other, { recursive: true, force: true });
  }
});

test("the result is a checkpoint candidate with the whole before and after text", async () => {
  const { root, nb, cleanup } = await project();
  try {
    const ctx = context(root);
    await readFirst(ctx, nb);
    const before = await readFile(nb, "utf8");
    const output = await edit(ctx, { notebook_path: nb, cell_id: "intro", new_source: "# New title" });
    const candidate = getFileMutationCheckpointCandidate(output);
    assert.ok(candidate);
    assert.equal(candidate.originalFile, before);
    assert.equal(candidate.content, await readFile(nb, "utf8"));
    assert.ok(candidate.structuredPatch.length > 0);
  } finally {
    await cleanup();
  }
});

function executor(root: string, mode: CollaborationMode) {
  const registry = createToolRegistry();
  registry.register(notebookEditToolEntry);
  registry.register(readToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: "deny", reason: "Denied by the user" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    mode,
  });
  return {
    requests,
    read: (path: string) => instance.execute({ id: "read", name: "Read", input: { file_path: path } }),
    run: (input: unknown) => instance.execute({ id: `call_${requests.length}`, name: "NotebookEdit", input }),
  };
}

test("permissions: Accept edits allows it, Ask before changes asks, a notebook linked to a secret asks even in Full access", async () => {
  const { root, nb, cleanup } = await project();
  try {
    const edits = executor(root, "edit");
    assert.equal((await edits.read(nb)).success, true);
    const allowed = await edits.run({ notebook_path: nb, cell_id: "intro", new_source: "# Edited" });
    assert.equal(allowed.success, true, JSON.stringify(allowed));
    assert.equal(edits.requests.length, 0);

    const build = executor(root, "build");
    assert.equal((await build.read(nb)).success, true);
    assert.equal((await build.run({ notebook_path: nb, cell_id: "intro", new_source: "# Again" })).success, false);
    assert.equal(build.requests.length, 1);
    assert.equal(build.requests[0]!.optionsPolicy, undefined);

    await writeFile(join(root, ".env"), "TOKEN=sk-live-secret\n");
    await symlink(join(root, ".env"), join(root, "secret.ipynb"));
    const full = executor(root, "yolo");
    const secret = await full.run({ notebook_path: join(root, "secret.ipynb"), cell_index: 0, new_source: "x" });
    assert.equal(secret.success, false);
    assert.equal(full.requests.length, 1);
    assert.equal(full.requests[0]!.optionsPolicy, "secret-read");
    assert.doesNotMatch(JSON.stringify(secret), /sk-live-secret/u);
    assert.equal(await readFile(join(root, ".env"), "utf8"), "TOKEN=sk-live-secret\n");
  } finally {
    await cleanup();
  }
});
