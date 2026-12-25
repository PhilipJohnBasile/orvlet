// Run with: pnpm exec tsx --test packages/services/test/designDrafts.row2595.test.ts
// Row 2595 (specs/design-canvas.md, "Drafts"): a draft design starts outside the project and reaches
// <project>/design/ only through saveDesignDraft, which never overwrites and never deletes the draft.
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DESIGN_PROTOTYPE_TEMPLATE, isDesignDraftPath } from "@orvlet/shared/design-canvas";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../src/artifacts/designDocuments.js";

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-drafts-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project);
  const dataRoot = join(base, "data");
  const store = withDesignDocuments(
    createArtifactStore({ rootDir: join(base, "artifacts") }),
    async (params) => params.taskId !== "stranger" && params.workspaceIdentity === (params.taskId === "linked" ? "remote:abc" : undefined),
    () => dataRoot,
  );
  return { base, project, dataRoot, store };
}

test("a draft starts outside the project and is captured", async (t) => {
  const { project, dataRoot, store } = await fixture(t);
  const draft = await store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "prototype", location: "draft" });
  assert.ok(draft.path.startsWith(join(dataRoot, "design-drafts")), draft.path);
  assert.ok(isDesignDraftPath(draft.path));
  assert.equal(await readFile(draft.path, "utf8"), DESIGN_PROTOTYPE_TEMPLATE);
  assert.equal(draft.artifact.kind, "html");
  assert.deepEqual(await readdir(project), [], "nothing was written into the project");
  const second = await store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "prototype", location: "draft" });
  assert.notEqual(second.path, draft.path, "the next free draft name");
  const deck = await store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "slides", location: "draft" });
  assert.match(deck.path, /deck-1\.slides\.md$/u);
  const scene = store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "scene", location: "draft" });
  await assert.rejects(scene, /prototypes and slide decks/u);
  const project1 = await store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "prototype" });
  assert.equal(project1.path, join(project, "design", "prototype-1.html"), "the default still creates in the project");
});

test("saving copies the draft into design/, never overwrites, keeps the draft", async (t) => {
  const { project, store } = await fixture(t);
  const draft = await store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "prototype", location: "draft" });
  await writeFile(draft.path, "<p>my edit</p>");
  const saved = await store.saveDesignDraft!({ taskId: "t1", workspacePath: project, path: draft.path });
  assert.equal(saved.path, join(project, "design", "prototype-1.html"));
  assert.equal(await readFile(saved.path, "utf8"), "<p>my edit</p>");
  assert.equal(await readFile(draft.path, "utf8"), "<p>my edit</p>", "the draft is kept");
  await writeFile(draft.path, "<p>second edit</p>");
  const again = await store.saveDesignDraft!({ taskId: "t1", workspacePath: project, path: draft.path });
  assert.equal(again.path, join(project, "design", "prototype-1-2.html"), "next free name, nothing overwritten");
  assert.equal(await readFile(saved.path, "utf8"), "<p>my edit</p>");
});

test("only this task's drafts can be saved, and only for the task's own project", async (t) => {
  const { base, project, store } = await fixture(t);
  const draft = await store.createDesignDocument!({ taskId: "t1", workspacePath: project, kind: "slides", location: "draft" });
  await assert.rejects(store.saveDesignDraft!({ taskId: "t2", workspacePath: project, path: draft.path }), /this task's drafts/u);
  await writeFile(join(base, "outside.html"), "x");
  await assert.rejects(store.saveDesignDraft!({ taskId: "t1", workspacePath: project, path: join(base, "outside.html") }), /this task's drafts/u);
  await assert.rejects(store.saveDesignDraft!({ taskId: "stranger", workspacePath: project, path: draft.path }), /does not belong/u);
  assert.deepEqual(await readdir(project), []);
});

test("a task's captured prototype edits only its draft and refuses a stale or foreign write", async (t) => {
  const { project, store } = await fixture(t);
  const scope = { taskId: "t1", workspacePath: project };
  const { path } = await store.createDesignDocument!({ ...scope, kind: "prototype", location: "draft" });
  const read = await store.readDesignDraft!({ ...scope, path });
  assert.equal(read.status, "ok");
  const edit = { ...scope, path, content: "<p>updated</p>", expectedSha256: read.version.sha256 };
  await assert.rejects(store.readDesignDraft!({ ...scope, taskId: "stranger", path }), /does not belong/);
  await assert.rejects(store.writeDesignDraft!({ ...edit, taskId: "t2" }), /this task/);
  const other = join(dirname(path), "prototype-999.html");
  await writeFile(other, read.content);
  await assert.rejects(store.readDesignDraft!({ ...scope, path: other }), /this task/);
  await assert.rejects(store.writeDesignDraft!({ ...edit, expectedSha256: "" }), /digest/);
  assert.equal((await store.writeDesignDraft!(edit)).status, "saved");
  assert.equal((await store.writeDesignDraft!({ ...edit, content: "stale" })).status, "conflict");
  assert.equal(await readFile(path, "utf8"), edit.content);
  assert.deepEqual(await readdir(project), []);
  const saved = await store.saveDesignDraft!({ ...scope, path });
  assert.equal(await readFile(saved.path, "utf8"), edit.content);
});

test("draft folder and file links cannot redirect reads, writes or save to project", async (t) => {
  const { base, project, store } = await fixture(t);
  const scope = { taskId: "t1", workspacePath: project };
  const { path } = await store.createDesignDocument!({ ...scope, kind: "prototype", location: "draft" });
  const read = await store.readDesignDraft!({ ...scope, path });
  assert.equal(read.status, "ok");
  const outside = join(base, "outside.html");
  await rename(path, outside);
  const check = async () => {
    await assert.rejects(store.readDesignDraft!({ ...scope, path }), /this task/);
    await assert.rejects(store.writeDesignDraft!({ ...scope, path, expectedSha256: read.version.sha256, content: "overwrite" }), /this task/);
    await assert.rejects(store.saveDesignDraft!({ ...scope, path }), /this task/);
  };
  await link(outside, path);
  await check();
  await rm(path);
  await symlink(outside, path);
  await check();
  await rm(path);
  await rm(dirname(path), { recursive: true });
  await symlink(base, dirname(path), "dir");
  await check();
  await assert.rejects(store.createDesignDocument!({ ...scope, kind: "prototype", location: "draft" }), /draft folder/);
  assert.equal(await readFile(outside, "utf8"), read.content);
  assert.deepEqual(await readdir(project), []);
});

test("draft operations normalize identity and reject another task scope at the same path", async (t) => {
  const { project, store } = await fixture(t);
  for (const [taskId, workspaceIdentity, other] of [["local", "  ", "remote:abc"], ["linked", "  remote:abc  ", "remote:other"]] as const) {
    const scope = { taskId, workspacePath: project, workspaceIdentity };
    const { path } = await store.createDesignDocument!({ ...scope, kind: "prototype", location: "draft" });
    const draft = await store.readDesignDraft!({ ...scope, path });
    assert.equal(draft.status, "ok");
    const update = { ...scope, path, expectedSha256: draft.version.sha256, content: "<p>fresh</p>" };
    const foreign = { ...update, workspaceIdentity: other };
    await assert.rejects(store.readDesignDraft!(foreign), /does not belong/);
    await assert.rejects(store.writeDesignDraft!(foreign), /does not belong/);
    await assert.rejects(store.saveDesignDraft!(foreign), /does not belong/);
    assert.equal((await store.writeDesignDraft!(update)).status, "saved");
    const saved = await store.saveDesignDraft!({ ...scope, path });
    assert.equal(await readFile(saved.path, "utf8"), update.content);
  }
});
