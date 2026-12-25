// Run with: pnpm exec tsx --test packages/services/test/elementFeedback.test.ts
// Element feedback on the host (specs/element-feedback.md, "Host operations"): snapshots of real
// .docx, .xlsx, .pptx, .md and .png files, edits, reopening with a new store, containment and the
// reviewed re-anchor.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildCellTarget,
  buildImageRegionTarget,
  buildSlideObjectTarget,
  buildTextTarget,
  type ElementSnapshot,
  type ElementTarget,
} from "@orvlet/shared";
import { readElementSnapshot } from "../src/reviewComments/elementSnapshot.js";
import { createReviewCommentStore } from "../src/reviewComments/reviewCommentStore.js";
import { buildDocx, buildPng, buildPptx, buildXlsx } from "../../../tests/fixtures/element-feedback-documents.row1490.js";

async function withWorkspace(body: (dirs: { root: string; workspace: string; data: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-element-feedback-"));
  const workspace = join(root, "project");
  const data = join(root, "data");
  await mkdir(workspace, { recursive: true });
  try {
    await body({ root, workspace, data });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const PARAGRAPHS = ["Quarterly report", "The quarterly revenue grew by 12 percent in the north region.", "Costs stayed flat."];
const BUDGET = [
  ["Item", "Q1", "Q2"],
  ["Rent", 100, 110],
  ["Travel", 40, 55],
];
const SLIDES = [
  { slideId: 256, objects: [{ id: 2, name: "Title 1", text: "Welcome" }] },
  { slideId: 257, objects: [{ id: 2, name: "Title 2", text: "Results" }, { id: 4, name: "Picture 3", picture: true }] },
];
const blue = (): [number, number, number] => [20, 60, 200];

test("snapshots of real Office, text and image files", async () => {
  await withWorkspace(async ({ workspace }) => {
    await writeFile(join(workspace, "report.docx"), buildDocx(PARAGRAPHS));
    await writeFile(join(workspace, "budget.xlsx"), buildXlsx([{ name: "Budget", rows: BUDGET }]));
    await writeFile(join(workspace, "deck.pptx"), buildPptx(SLIDES));
    await writeFile(join(workspace, "notes.md"), "# Notes\n\nShip on Friday.\n");
    await writeFile(join(workspace, "diagram.png"), buildPng(40, 30, blue));
    const docx = await readElementSnapshot(workspace, join(workspace, "report.docx"));
    assert.equal(docx.kind, "docx");
    assert.match(docx.text ?? "", /The quarterly revenue grew/u);
    const xlsx = await readElementSnapshot(workspace, join(workspace, "budget.xlsx"));
    assert.deepEqual(xlsx.sheets, [{ name: "Budget", cells: { A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110", A3: "Travel", B3: "40", C3: "55" } }]);
    const pptx = await readElementSnapshot(workspace, join(workspace, "deck.pptx"));
    assert.deepEqual(
      pptx.slides?.map((slide) => [slide.slideId, slide.index, slide.objects.map((object) => `${object.id}:${object.type}:${object.name}:${object.text}`)]),
      [
        ["256", 0, ["2:shape:Title 1:Welcome"]],
        ["257", 1, ["2:shape:Title 2:Results", "4:picture:Picture 3:"]],
      ],
    );
    const png = await readElementSnapshot(workspace, join(workspace, "diagram.png"));
    assert.deepEqual([png.image?.width, png.image?.height, png.image?.mediaType], [40, 30, "image/png"]);
    assert.ok(png.image?.previewBase64);
    const md = await readElementSnapshot(workspace, join(workspace, "notes.md"));
    assert.equal(md.text, "# Notes\n\nShip on Friday.\n");
  });
});

test("containment: outside the workspace, through a symlink, unsupported or missing", async () => {
  await withWorkspace(async ({ root, workspace }) => {
    await writeFile(join(root, "secret.md"), "outside");
    await symlink(join(root, "secret.md"), join(workspace, "link.md"));
    await assert.rejects(readElementSnapshot(workspace, join(root, "secret.md")), /outside the workspace/u);
    await assert.rejects(readElementSnapshot(workspace, join(workspace, "link.md")), /outside the workspace/u);
    await assert.rejects(readElementSnapshot(workspace, join(workspace, "file.exe")), /supports Markdown/u);
    await assert.rejects(readElementSnapshot(workspace, join(workspace, "missing.md")), /cannot be found/u);
    await assert.rejects(readElementSnapshot(workspace, "relative.md"), /must be absolute/u);
  });
});

test("comments on every element type survive edits and reopening; stale and deleted are flagged; re-anchor is reviewed", async () => {
  await withWorkspace(async ({ workspace, data }) => {
    const paths = {
      docx: join(workspace, "report.docx"),
      xlsx: join(workspace, "budget.xlsx"),
      pptx: join(workspace, "deck.pptx"),
      png: join(workspace, "diagram.png"),
      other: join(workspace, "other.png"),
    };
    await writeFile(paths.docx, buildDocx(PARAGRAPHS));
    await writeFile(paths.xlsx, buildXlsx([{ name: "Budget", rows: BUDGET }, { name: "Notes", rows: [["Owner", "Pat"]] }]));
    await writeFile(paths.pptx, buildPptx(SLIDES));
    await writeFile(paths.png, buildPng(40, 30, blue));
    await writeFile(paths.other, buildPng(40, 30, () => [200, 30, 30]));
    const store = createReviewCommentStore({ rootDir: data });
    const taskId = "task_1490";
    const add = async (path: string, build: (snapshot: ElementSnapshot) => ElementTarget, body: string) => {
      const snapshot = await readElementSnapshot(workspace, path);
      return store.add({
        taskId,
        anchor: { kind: "element", path, documentKind: snapshot.kind, documentSha256: snapshot.sha256, target: build(snapshot) },
        body,
      });
    };
    const text = (await readElementSnapshot(workspace, paths.docx)).text!;
    const quoteAt = text.indexOf("quarterly revenue");
    const docMoved = await add(paths.docx, () => buildTextTarget(text, quoteAt, quoteAt + "quarterly revenue".length), "Say income");
    const costsAt = text.indexOf("Costs stayed flat.");
    const docDeleted = await add(paths.docx, () => buildTextTarget(text, costsAt, costsAt + "Costs stayed flat.".length), "Explain costs");
    const cellMoved = await add(paths.xlsx, (s) => buildCellTarget(s.sheets![0]!, "C3"), "Is travel right?");
    const cellChanged = await add(paths.xlsx, (s) => buildCellTarget(s.sheets![0]!, "B2"), "Rent looks low");
    const cellSheetGone = await add(paths.xlsx, (s) => buildCellTarget(s.sheets![1]!, "B1"), "Who is Pat?");
    const slideMoved = await add(paths.pptx, (s) => buildSlideObjectTarget(s.slides![1]!, "2"), "Bigger title");
    const slideDeleted = await add(paths.pptx, (s) => buildSlideObjectTarget(s.slides![0]!, "2"), "Warmer welcome");
    const regionStale = await add(paths.png, (s) => buildImageRegionTarget(s, { x: 0.1, y: 0.2, w: 0.3, h: 0.25 }), "Blur this");
    const regionOther = await add(paths.other, (s) => buildImageRegionTarget(s, { x: 0.1, y: 0.2, w: 0.3, h: 0.25 }), "Same box, other image");

    const before = await store.resolveElements({ taskId, workspacePath: workspace });
    assert.ok(before.every((entry) => entry.state === "current"), JSON.stringify(before));

    // Edits: a paragraph inserted and one deleted; a row inserted above Travel, rent changed, a sheet
    // deleted; slides reordered and the first slide replaced by a new one; the first image repainted.
    await writeFile(paths.docx, buildDocx(["Quarterly report", "Summary first.", PARAGRAPHS[1]!]));
    await writeFile(
      paths.xlsx,
      buildXlsx([{ name: "Budget", rows: [["Item", "Q1", "Q2"], ["Rent", 90, 110], ["Food", 70, 80], ["Travel", 40, 55]] }]),
    );
    await writeFile(
      paths.pptx,
      buildPptx([SLIDES[1]!, { slideId: 258, objects: [{ id: 2, name: "Title 1", text: "Welcome" }] }]),
    );
    await writeFile(paths.png, buildPng(40, 30, (x) => (x < 20 ? [20, 60, 200] : [250, 250, 250])));

    // Reopen: a new store instance over the same data folder (as after a relaunch).
    const reopened = createReviewCommentStore({ rootDir: data });
    assert.equal((await reopened.list({ taskId })).length, 9);
    const after = new Map((await reopened.resolveElements({ taskId, workspacePath: workspace })).map((entry) => [entry.id, entry]));
    const state = (id: string) => after.get(id)?.state;
    assert.equal(state(docMoved.id), "moved");
    assert.equal(state(docDeleted.id), "deleted");
    assert.equal(state(cellMoved.id), "moved");
    const movedCell = after.get(cellMoved.id)!.location;
    assert.equal(movedCell?.type === "cell" && movedCell.cell, "C4");
    assert.equal(state(cellChanged.id), "stale");
    assert.equal(state(cellSheetGone.id), "deleted");
    assert.equal(state(slideMoved.id), "moved");
    // Slide 256 is gone; slide 258 at its old position has an object with the same id and text.
    assert.equal(state(slideDeleted.id), "deleted");
    assert.equal(state(regionStale.id), "stale");
    assert.equal(state(regionOther.id), "current", "a region with the same coordinates on another image is untouched");

    // Re-anchor: refused for deleted, accepted for stale and moved, and then current.
    await assert.rejects(reopened.reanchor({ taskId, workspacePath: workspace, id: docDeleted.id }), /was deleted/u);
    const rebased = await reopened.reanchor({ taskId, workspacePath: workspace, id: cellChanged.id });
    assert.equal(rebased.anchor.kind === "element" && rebased.anchor.target.type === "cell" && rebased.anchor.target.value, "90");
    await reopened.reanchor({ taskId, workspacePath: workspace, id: cellMoved.id });
    const again = new Map((await reopened.resolveElements({ taskId, workspacePath: workspace })).map((entry) => [entry.id, entry.state]));
    assert.equal(again.get(cellChanged.id), "current");
    assert.equal(again.get(cellMoved.id), "current");
    // Editing and resolving keep the anchor.
    await reopened.update({ taskId, id: slideMoved.id, body: "Bigger title, please" });
    const listed = await reopened.list({ taskId });
    assert.equal(listed.find((entry) => entry.id === slideMoved.id)?.body, "Bigger title, please");
    // A deleted file is flagged.
    await rm(paths.other);
    const gone = (await reopened.resolveElements({ taskId, workspacePath: workspace })).find((entry) => entry.id === regionOther.id);
    assert.equal(gone?.state, "deleted");
  });
});

test("re-anchoring a position-anchored stale cell rebuilds its fingerprints, so it resolves current", async () => {
  await withWorkspace(async ({ workspace, data }) => {
    const path = join(workspace, "budget.xlsx");
    const head = ["Item", "Q1", "Q2"];
    await writeFile(path, buildXlsx([{ name: "Budget", rows: [head, ["Travel", 40, 55], ["Travel", 45, 60]] }]));
    const store = createReviewCommentStore({ rootDir: data });
    const taskId = "task_reanchor_position";
    const snapshot = await readElementSnapshot(workspace, path);
    const target = buildCellTarget(snapshot.sheets![0]!, "C2");
    assert.equal(target.rowKey, undefined);
    const comment = await store.add({
      taskId,
      anchor: { kind: "element", path, documentKind: snapshot.kind, documentSha256: snapshot.sha256, target },
      body: "Check this",
    });
    // Another cell of the commented row changes (B2 40 -> 41): stale, with C2 offered for a re-anchor.
    await writeFile(path, buildXlsx([{ name: "Budget", rows: [head, ["Travel", 41, 55], ["Travel", 45, 60]] }]));
    const [before] = await store.resolveElements({ taskId, workspacePath: workspace });
    assert.equal(before?.state, "stale");
    assert.equal(before?.location?.type === "cell" && before.location.cell, "C2");
    const rebased = await store.reanchor({ taskId, workspacePath: workspace, id: comment.id });
    const stored = rebased.anchor.kind === "element" ? rebased.anchor.target : null;
    assert.equal(stored?.type === "cell" && stored.cell, "C2");
    assert.notEqual(stored?.type === "cell" && stored.rowFingerprint, target.rowFingerprint);
    assert.equal(stored?.type === "cell" && stored.rowKey, undefined, "the duplicate label is still not a key");
    const [after] = await store.resolveElements({ taskId, workspacePath: workspace });
    assert.equal(after?.state, "current");
  });
});

test("an element anchor whose target does not match the file kind is refused", async () => {
  await withWorkspace(async ({ data }) => {
    const store = createReviewCommentStore({ rootDir: data });
    await assert.rejects(
      store.add({
        taskId: "t",
        anchor: {
          kind: "element",
          path: "/w/a.xlsx",
          documentKind: "xlsx",
          documentSha256: "a".repeat(64),
          target: { type: "text", quote: "x", prefix: "", suffix: "", start: 0 },
        },
        body: "No",
      }),
      /does not match/u,
    );
  });
});
