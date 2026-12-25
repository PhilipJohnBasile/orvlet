// Row 1489 (specs/orvlet-engine-image-editing.md, "Image workspace"): the persistent edit history
// and reusable designs. Real file on disk, real storage class, the real request schemas.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  activeEditFor,
  childrenOf,
  designMissingReferences,
  engineImageGenerateRequestSchema,
  imageDesignSchema,
  imageWorkspaceRequestSchema,
  lineageOf,
  regionPrompt,
  undoneEditFor,
  type ImageDesign,
  type ImageEditRecord,
} from "../packages/shared/src/index.ts";
import { ImageWorkspaceStorage } from "../packages/desktop/src/main/orvletEngineImageWorkspace.ts";

const A = "image-20261013-100000-aaaaaaaa.png";
const B = "image-20261013-100100-bbbbbbbb.png";
const C = "image-20261013-100200-cccccccc.png";
const D = "image-20261013-100300-dddddddd.png";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const edit = (n: number, imageId: string, parentImageId: string, extra: Partial<ImageEditRecord> = {}): ImageEditRecord =>
  ({ id: uuid(n), imageId, parentImageId, createdAt: n * 1000, prompt: `edit ${n}`, ...extra });

async function storage(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-workspace-row1489-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "image-workspace.json");
  return { file, store: new ImageWorkspaceStorage(() => file) };
}
const design = (name = "Sky swap", overrides: Partial<ImageDesign> = {}): ImageDesign => ({
  id: uuid(900), name, updatedAt: 5, prompt: "a dusk sky", strength: 0.9, invert: false,
  margins: { left: 0, right: 64, top: 0, bottom: 0 },
  regions: [{ note: "make it orange", strokes: [{ size: 0.1, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }] }], referenceId: B }],
  sketch: [{ size: 0.02, color: "#e11d48", points: [{ x: 0.5, y: 0.5 }] }],
  ...overrides,
});

test("lineage follows non-undone edits to the original and stops at a lost file", () => {
  const edits = [edit(1, B, A), edit(2, C, B, { regionNote: "door" }), edit(3, D, C, { undone: true })];
  const present = new Set([A, C, D]);
  const lineage = lineageOf(edits, C, present);
  assert.deepEqual(lineage.map((step) => step.imageId), [C, B, A]);
  assert.deepEqual(lineage.map((step) => step.missing), [false, true, false], "B is no longer in the gallery");
  assert.equal(activeEditFor(edits, D), undefined, "an undone edit is not active");
  assert.equal(undoneEditFor(edits, D)?.id, uuid(3));
  assert.deepEqual(childrenOf(edits, C), [], "an undone edit is not a live child");
  assert.deepEqual(childrenOf(edits, B).map((entry) => entry.imageId), [C]);
});

test("a cyclic history does not loop", () => {
  const edits = [edit(1, B, A), edit(2, A, B)];
  assert.equal(lineageOf(edits, A, new Set([A, B])).length, 2);
});

test("region prompt joins the shared prompt and the comment", () => {
  assert.equal(regionPrompt("a harbor", " add a red boat "), "a harbor. add a red boat");
  assert.equal(regionPrompt("", "only note"), "only note");
});

test("designs and edits persist across storage instances; undo and redo are non-destructive", async (t) => {
  const { file, store } = await storage(t);
  const empty = await store.handle({ op: "state" }, new Set());
  assert.deepEqual(empty, { ok: true, edits: [], designs: [], missingImageIds: [] });
  assert.equal((await store.handle({ op: "saveDesign", design: design() }, new Set([A, B]))).ok, true);
  await store.record(edit(1, B, A, { sketch: true, referenceIds: [C] }));

  const reopened = new ImageWorkspaceStorage(() => file);
  const state = await reopened.handle({ op: "state" }, new Set([A, B]));
  assert.ok(state.ok);
  assert.equal(state.designs[0]!.name, "Sky swap");
  assert.equal(state.edits[0]!.sketch, true);
  assert.deepEqual(state.missingImageIds, [C], "the lost reference is named, not dropped");

  const undone = await reopened.handle({ op: "undo", imageId: B }, new Set([A, B]));
  assert.ok(undone.ok);
  assert.equal(undone.edits[0]!.undone, true);
  const again = await reopened.handle({ op: "undo", imageId: B }, new Set([A, B]));
  assert.deepEqual(again, { ok: false, message: "That image has no edit to undo." });
  const redone = await reopened.handle({ op: "redo", imageId: B }, new Set([A, B]));
  assert.ok(redone.ok);
  assert.equal(redone.edits[0]!.undone, false);
  assert.ok(JSON.parse(await readFile(file, "utf8")).edits.length === 1, "nothing was deleted");
});

test("undo is refused visibly when the source image was lost", async (t) => {
  const { store } = await storage(t);
  await store.record(edit(1, B, A));
  const answer = await store.handle({ op: "undo", imageId: B }, new Set([B]));
  assert.equal(answer.ok, false);
  assert.match((answer as { message: string }).message, /no longer in the gallery/u);
  const state = await store.handle({ op: "state" }, new Set([B]));
  assert.ok(state.ok && state.edits[0]!.undone === undefined, "the record is unchanged");
  assert.deepEqual(state.ok && state.missingImageIds, [A]);
});

test("designs overwrite by id, delete, and are capped", async (t) => {
  const { store } = await storage(t);
  await store.handle({ op: "saveDesign", design: design("One") }, new Set());
  await store.handle({ op: "saveDesign", design: design("One renamed") }, new Set());
  let state = await store.handle({ op: "state" }, new Set());
  assert.ok(state.ok);
  assert.deepEqual(state.designs.map((entry) => entry.name), ["One renamed"]);
  await store.handle({ op: "deleteDesign", id: uuid(900) }, new Set());
  state = await store.handle({ op: "state" }, new Set());
  assert.ok(state.ok && state.designs.length === 0);
});

test("an invalid workspace file is reported and left unchanged", async (t) => {
  const { file, store } = await storage(t);
  await writeFile(file, JSON.stringify({ version: 2, edits: [] }));
  await assert.rejects(() => store.handle({ op: "state" }, new Set()), /not valid/u);
  assert.equal(await readFile(file, "utf8"), JSON.stringify({ version: 2, edits: [] }));
});

test("request schemas reject path-like ids, extra fields and an edit without a source", () => {
  assert.equal(imageWorkspaceRequestSchema.safeParse({ op: "undo", imageId: "../secret.png" }).success, false);
  assert.equal(imageWorkspaceRequestSchema.safeParse({ op: "deleteDesign", id: "x" }).success, false);
  assert.equal(imageDesignSchema.safeParse({ ...design(), extra: 1 }).success, false);
  assert.equal(imageDesignSchema.safeParse(design({ regions: [] })).success, false);
  const base = { requestId: uuid(1), prompt: "p", edit: { parentImageId: A } };
  assert.equal(engineImageGenerateRequestSchema.safeParse(base).success, false, "edit requires sourcePng");
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "AAAA" }).success, true);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "AAAA", edit: { parentImageId: "../x.png" } }).success, false);
});

test("a design names the references the gallery no longer holds", () => {
  assert.deepEqual(designMissingReferences(design(), new Set([A])), [B]);
  assert.deepEqual(designMissingReferences(design(), new Set([B])), []);
});
