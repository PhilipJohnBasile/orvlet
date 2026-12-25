// Studio S-1 (specs/studio.md): Imported is everything no project holds; an item is in at most one project; deleting a project
// returns its items to Imported; the store validates, persists and refuses duplicates.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { STUDIO_IMPORTED_ID, assignStudioItem, studioProjectRequestSchemas, studioProjectViews, type StudioProject } from "../packages/shared/src/train-and-export/index.ts";
import { StudioProjects } from "../packages/desktop/src/main/training/studioProjectsS1.ts";

const project = (id: string, name: string, extra: Partial<StudioProject> = {}): StudioProject => ({ id, name, goal: "", createdAt: 1, jobIds: [], adapterIds: [], ...extra });
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const state = { jobs: [{ id: "j1" }, { id: "j2" }, { id: "j3" }], adapters: [{ record: { id: "a1" } }, { record: { id: "a2" } }] };

test("Imported holds what no project holds, then projects by name", () => {
  const views = studioProjectViews([project(B, "Zeta", { jobIds: ["j2"] }), project(A, "Alpha", { adapterIds: ["a1"] })], state);
  assert.deepEqual(views.map((view) => view.name), ["Imported", "Alpha", "Zeta"]);
  assert.equal(views[0]!.imported, true);
  assert.deepEqual(views[0]!.jobs.map((job) => job.id), ["j1", "j3"]);
  assert.deepEqual(views[0]!.adapters.map((adapter) => adapter.record.id), ["a2"]);
  assert.deepEqual(views[1]!.adapters.map((adapter) => adapter.record.id), ["a1"]);
  assert.deepEqual(views[2]!.jobs.map((job) => job.id), ["j2"]);
  assert.equal(studioProjectViews([], state)[0]!.jobs.length, 3, "with no projects, everything is Imported");
});

test("an item moves between projects and back to Imported, never held twice", () => {
  const start = [project(A, "Alpha", { jobIds: ["j1"] }), project(B, "Zeta")];
  const moved = assignStudioItem(start, B, "job", "j1");
  assert.deepEqual([moved[0]!.jobIds, moved[1]!.jobIds], [[], ["j1"]]);
  const back = assignStudioItem(moved, STUDIO_IMPORTED_ID, "job", "j1");
  assert.deepEqual([back[0]!.jobIds, back[1]!.jobIds], [[], []]);
  assert.throws(() => assignStudioItem(start, "33333333-3333-4333-8333-333333333333", "job", "j1"), /does not exist/u);
  assert.equal(studioProjectRequestSchemas[3].safeParse({ op: "assignToStudioProject", projectId: "nope", kind: "job", id: "j1" }).success, false);
  assert.equal(studioProjectRequestSchemas[1].safeParse({ op: "createStudioProject", name: "  ", goal: "" }).success, false);
});

test("the store persists projects, refuses a duplicate name, and a deleted project's items return to Imported", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-projects-"));
  try {
    const file = join(dir, "studio", "projects.json");
    const store = new StudioProjects(file, () => 5);
    const created = await store.create({ name: "Support bot", goal: "Answer tickets", baseModel: "orvlet/tiny" });
    assert.equal(created.length, 1);
    await assert.rejects(store.create({ name: "support BOT", goal: "" }), /already exists/u);
    const id = created[0]!.id;
    await store.assign(id, "job", "j1");
    const saved = JSON.parse(await readFile(file, "utf8")) as { records: StudioProject[] };
    assert.deepEqual(saved.records[0]!.jobIds, ["j1"]);
    assert.equal(saved.records[0]!.baseModel, "orvlet/tiny");
    assert.equal(studioProjectViews(await new StudioProjects(file, () => 6).list(), state)[0]!.jobs.length, 2, "j1 is held by the project");
    await store.delete(id);
    assert.equal(studioProjectViews(await store.list(), state)[0]!.jobs.length, 3, "deleting returns j1 to Imported");
    await assert.rejects(store.delete(id), /does not exist/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
