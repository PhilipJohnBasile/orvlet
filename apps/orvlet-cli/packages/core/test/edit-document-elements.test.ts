// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/edit-document-elements.test.ts
// EditDocumentElements (specs/element-feedback.md, "Applying edits"): documents written by Orvlet's
// own CreateDocument writers are edited element by element through the real file-system adapter;
// untouched elements and parts stay identical, a change made after the review is refused at the
// write, text edits produce an undoable checkpoint, and cited sources are recorded by hash.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CreateDocumentInputSchema } from "@orvlet/contracts";
import { buildCellTarget, elementEditTargetFor } from "@orvlet/shared";
import { buildElementSnapshot } from "@orvlet/shared/element-snapshot";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { getFileMutationCheckpointCandidate } from "../src/runtime/helpers/rewind.ts";
import { buildDocument } from "../src/tool/handlers/create-document.ts";
import { editDocumentElementsToolEntry, formatEditDocumentElementsModelContent } from "../src/tool/handlers/edit-document-elements.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function workspace(body: (root: string, context: ToolExecutionContext, port: NodeFileSystemAdapter) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-edit-elements-"));
  const port = new NodeFileSystemAdapter();
  const context = {
    toolCallId: "call_1",
    abortSignal: new AbortController().signal,
    workingDirectory: root,
    workspaceRoot: root,
    fileSystemPort: port,
  } as unknown as ToolExecutionContext;
  try {
    await body(root, context, port);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function created(input: Record<string, unknown>): Buffer {
  return buildDocument(CreateDocumentInputSchema.parse(input), "2026-10-11T00:00:00.000Z").bytes;
}

test("Word, Excel and PowerPoint files from CreateDocument: only the named elements change", async () => {
  await workspace(async (root, context) => {
    const docx = join(root, "report.docx");
    await writeFile(docx, created({ file_path: docx, content: "# Report\n\nRevenue grew by 12 percent.\n\nCosts stayed flat.\n\nHiring continues." }));
    const docBefore = buildElementSnapshot(docx, "docx", await readFile(docx));
    const start = docBefore.text!.indexOf("12 percent");
    const docOut = await editDocumentElementsToolEntry.handler(
      { file_path: "report.docx", expected_sha256: docBefore.sha256, edits: [{ type: "text", quote: "12 percent", start, new_text: "14 percent" }] },
      context,
    );
    const docAfter = buildElementSnapshot(docx, "docx", await readFile(docx));
    assert.equal(docAfter.text, docBefore.text!.replace("12 percent", "14 percent"));
    assert.deepEqual((docOut as { proof: { editedParts: string[] } }).proof.editedParts, ["word/document.xml"]);
    // A binary document reports no text checkpoint.
    assert.equal(getFileMutationCheckpointCandidate(docOut), undefined);

    const xlsx = join(root, "budget.xlsx");
    await writeFile(xlsx, created({ file_path: xlsx, sheets: [{ name: "Budget", rows: [["Item", "Q1", "Q2"], ["Rent", 100, 110], ["Travel", 40, 55]] }, { name: "Notes", rows: [["Owner", "Pat"]] }] }));
    const sheetBefore = buildElementSnapshot(xlsx, "xlsx", await readFile(xlsx));
    await editDocumentElementsToolEntry.handler(
      { file_path: xlsx, expected_sha256: sheetBefore.sha256, edits: [{ type: "cell", sheet: "Budget", cell: "C3", value: "55", new_value: "60" }] },
      context,
    );
    const sheetAfter = buildElementSnapshot(xlsx, "xlsx", await readFile(xlsx));
    const expectedCells = structuredClone(sheetBefore.sheets!);
    expectedCells[0]!.cells.C3 = "60";
    assert.deepEqual(sheetAfter.sheets, expectedCells);

    const pptx = join(root, "deck.pptx");
    await writeFile(pptx, created({ file_path: pptx, slides: [{ title: "Welcome", bullets: ["One", "Two"] }, { title: "Results", body: "Up 12%" }] }));
    const deckBefore = buildElementSnapshot(pptx, "pptx", await readFile(pptx));
    const slide = deckBefore.slides![1]!;
    const body = slide.objects.find((object) => object.text === "Up 12%")!;
    await editDocumentElementsToolEntry.handler(
      { file_path: pptx, expected_sha256: deckBefore.sha256, edits: [{ type: "slideObject", slide_id: slide.slideId, object_id: body.id, text: "Up 12%", new_text: "Up 14%" }] },
      context,
    );
    const deckAfter = buildElementSnapshot(pptx, "pptx", await readFile(pptx));
    const expectedSlides = structuredClone(deckBefore.slides!);
    expectedSlides[1]!.objects.find((object) => object.id === body.id)!.text = "Up 14%";
    assert.deepEqual(deckAfter.slides, expectedSlides);
  });
});

test("a change after the review is refused and nothing is written; a stale hash is refused", async () => {
  await workspace(async (root, context, port) => {
    const path = join(root, "outline.md");
    await writeFile(path, "# Outline\n\n- Revenue grew by 12 percent.\n- Costs stayed flat.\n");
    const original = await readFile(path);
    // A file changed after the review: another hash.
    await writeFile(path, "# Outline\n\n- Revenue grew by 12 percent.\n- Costs stayed flat.\n- New user line.\n");
    await assert.rejects(
      editDocumentElementsToolEntry.handler({ file_path: path, expected_sha256: sha(original), edits: [{ type: "text", quote: "12 percent", start: "# Outline\n\n- Revenue grew by ".length, new_text: "14 percent" }] }, context),
      /changed since it was reviewed/u,
    );
    assert.match(await readFile(path, "utf8"), /New user line/u);

    // A change between the read and the write (simulated in the write path) is refused at the write.
    const current = await readFile(path);
    const racing = {
      ...context,
      fileSystemPort: Object.assign(Object.create(port), {
        supportsConditionalMutations: port.supportsConditionalMutations,
        readBinaryFile: port.readBinaryFile.bind(port),
        writeTextFile: async (request: Parameters<NodeFileSystemAdapter["writeTextFile"]>[0]) => {
          await new Promise((done) => setTimeout(done, 20));
          await writeFile(path, "# Outline\n\nSomeone else rewrote this.\n");
          return port.writeTextFile(request);
        },
      }),
    } as unknown as ToolExecutionContext;
    await assert.rejects(
      editDocumentElementsToolEntry.handler({ file_path: path, expected_sha256: sha(current), edits: [{ type: "text", quote: "12 percent", start: "# Outline\n\n- Revenue grew by ".length, new_text: "14 percent" }] }, racing),
      /changed while the edit was prepared/u,
    );
    assert.equal(await readFile(path, "utf8"), "# Outline\n\nSomeone else rewrote this.\n");
  });
});

test("a feedback item's cell edit target: applied while it resolves, refused once its row label is ambiguous", async () => {
  await workspace(async (root, context) => {
    const xlsx = join(root, "budget.xlsx");
    const rows = [["Item", "Q1", "Q2"], ["Rent", 100, 110], ["Travel", 40, 55]];
    await writeFile(xlsx, created({ file_path: xlsx, sheets: [{ name: "Budget", rows }] }));
    const before = buildElementSnapshot(xlsx, "xlsx", await readFile(xlsx));
    const target = elementEditTargetFor(buildCellTarget(before.sheets![0]!, "C3"))!;
    // A second "Travel" row added after the comment: C3 still holds 55, but the anchor is ambiguous.
    await writeFile(xlsx, created({ file_path: xlsx, sheets: [{ name: "Budget", rows: [...rows, ["Travel", 1, 2]] }] }));
    const duplicated = await readFile(xlsx);
    await assert.rejects(
      editDocumentElementsToolEntry.handler({ file_path: xlsx, expected_sha256: sha(duplicated), edits: [{ ...target, new_value: "60" }] }, context),
      /cannot be edited without guessing \(More than one row is labelled "Travel"/u,
    );
    assert.deepEqual(await readFile(xlsx), duplicated);
    await writeFile(xlsx, created({ file_path: xlsx, sheets: [{ name: "Budget", rows }] }));
    const original = await readFile(xlsx);
    await editDocumentElementsToolEntry.handler({ file_path: xlsx, expected_sha256: sha(original), edits: [{ ...target, new_value: "60" }] }, context);
    assert.equal(buildElementSnapshot(xlsx, "xlsx", await readFile(xlsx)).sheets![0]!.cells.C3, "60");
  });
});

test("a scoped text revision with a cited source: checkpoint for undo, other text unchanged, source hash recorded", async () => {
  await workspace(async (root, context) => {
    const path = join(root, "outline.md");
    const text = "# Outline\n\n- Revenue grew by 12 percent.\n- Costs stayed flat.\n- Revenue grew by 12 percent.\n";
    await writeFile(path, text);
    await writeFile(join(root, "notes.md"), "Measured growth: 14 percent (Q3 ledger).\n");
    const start = text.indexOf("12 percent");
    const output = await editDocumentElementsToolEntry.handler(
      {
        file_path: "outline.md",
        expected_sha256: sha(Buffer.from(text)),
        edits: [{ type: "text", quote: "12 percent", start, new_text: "14 percent [source: notes.md]" }],
        sources: ["notes.md"],
      },
      context,
    );
    const after = await readFile(path, "utf8");
    assert.equal(after, `${text.slice(0, start)}14 percent [source: notes.md]${text.slice(start + 10)}`);
    // The second, identical bullet is untouched.
    assert.ok(after.endsWith("- Revenue grew by 12 percent.\n"));
    const record = output as { sources: Array<{ path: string; sha256: string }>; proof: { unchangedCharacters: number } };
    assert.deepEqual(record.sources, [{ path: join(root, "notes.md"), sha256: sha(Buffer.from("Measured growth: 14 percent (Q3 ledger).\n")) }]);
    assert.equal(record.proof.unchangedCharacters, text.length - 10);
    const checkpoint = getFileMutationCheckpointCandidate(output);
    assert.equal(checkpoint?.originalFile, text);
    assert.equal(checkpoint?.content, after);
    assert.ok(checkpoint!.structuredPatch.length === 1);
    const model = String(formatEditDocumentElementsModelContent(output));
    assert.match(model, /Text at character \d+: "12 percent" → "14 percent \[source: notes\.md\]"/u);
    assert.match(model, /cited .*notes\.md \(SHA-256 [0-9a-f]{64}\)/u);

    await assert.rejects(
      editDocumentElementsToolEntry.handler({ file_path: "outline.md", expected_sha256: sha(Buffer.from(after)), edits: [{ type: "text", quote: "Costs", start: after.indexOf("Costs"), new_text: "Spend" }], sources: ["missing.md"] }, context),
      /cited source missing\.md does not exist/u,
    );
    await assert.rejects(
      editDocumentElementsToolEntry.handler({ file_path: "outline.md", expected_sha256: sha(Buffer.from(after)), edits: [{ type: "text", quote: "Costs", start: after.indexOf("Costs"), new_text: "Spend" }], sources: ["../outside.md"] }, context),
      /outside the workspace/u,
    );
    assert.equal(await readFile(path, "utf8"), after);
    assert.equal(editDocumentElementsToolEntry.permission.permission, "edit");
    assert.equal(editDocumentElementsToolEntry.metadata.needsApproval, true);
  });
});
