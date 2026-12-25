// Run with: pnpm exec tsx --test packages/services/test/designDocuments.test.ts
// Design canvas starter files (specs/design-canvas.md): created under design/ with the next free
// number, never overwritten, captured as artifacts of the task; bad paths and folders that are not
// the task's own workspace refused.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DESIGN_PROTOTYPE_TEMPLATE, DESIGN_SLIDES_TEMPLATE } from "@orvlet/shared/design-canvas";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../src/artifacts/designDocuments.js";

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-design-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project);
  // The task index of this fixture: "stranger" belongs to no project, everything else to any folder.
  const checks: Array<{ taskId: string; workspacePath: string; workspaceIdentity?: string }> = [];
  const store = withDesignDocuments(createArtifactStore({ rootDir: join(base, "artifacts") }), async (params) => {
    checks.push(params);
    return params.taskId !== "stranger";
  });
  return { base, project, store, checks };
}

test("starter files are created with the next free number and captured", async (t) => {
  const { project, store } = await fixture(t);
  const first = await store.createDesignDocument!({ taskId: "task-1", workspacePath: project, kind: "prototype" });
  assert.equal(first.path, join(project, "design", "prototype-1.html"));
  assert.equal(await readFile(first.path, "utf8"), DESIGN_PROTOTYPE_TEMPLATE);
  assert.equal(first.artifact.kind, "html");
  assert.equal(first.created, true);

  await writeFile(join(project, "design", "prototype-2.html"), "mine");
  const third = await store.createDesignDocument!({ taskId: "task-1", workspacePath: project, kind: "prototype" });
  assert.equal(third.path, join(project, "design", "prototype-3.html"));
  assert.equal(await readFile(join(project, "design", "prototype-2.html"), "utf8"), "mine", "never overwritten");

  const deck = await store.createDesignDocument!({ taskId: "task-1", workspacePath: project, kind: "slides" });
  assert.equal(deck.path, join(project, "design", "deck-1.slides.md"));
  assert.equal(await readFile(deck.path, "utf8"), DESIGN_SLIDES_TEMPLATE);
  assert.equal(deck.artifact.kind, "markdown");

  const listed = await store.listArtifacts({ taskId: "task-1" });
  assert.deepEqual(listed.map((artifact) => artifact.path).sort(), [
    join(project, "design", "deck-1.slides.md"),
    join(project, "design", "prototype-1.html"),
    join(project, "design", "prototype-3.html"),
  ]);
});

test("relative, missing and linked-outside paths are refused", async (t) => {
  const { base, project, store } = await fixture(t);
  await assert.rejects(store.createDesignDocument!({ taskId: "t", workspacePath: "project", kind: "slides" }), /project folder/);
  await assert.rejects(store.createDesignDocument!({ taskId: "t", workspacePath: join(base, "missing"), kind: "slides" }), /does not exist/);
  await assert.rejects(store.createDesignDocument!({ taskId: "t", workspacePath: project, kind: "script" as never }), /Unknown design document kind/);
  const outside = join(base, "outside");
  await mkdir(outside);
  await symlink(outside, join(project, "design"));
  await assert.rejects(store.createDesignDocument!({ taskId: "t", workspacePath: project, kind: "prototype" }), /is a link/);
});

test("a folder that is not the task's own workspace is refused before anything is written", async (t) => {
  const { project, store, checks } = await fixture(t);
  await assert.rejects(
    store.createDesignDocument!({ taskId: "stranger", workspacePath: project, kind: "prototype" }),
    /does not belong to that project/,
  );
  await assert.rejects(readFile(join(project, "design", "prototype-1.html"), "utf8"), /ENOENT/);
  await store.createDesignDocument!({ taskId: "task-9", workspacePath: project, workspaceIdentity: "remote:mac-2:/p", kind: "slides" });
  assert.deepEqual(checks.at(-1), { taskId: "task-9", workspacePath: project, workspaceIdentity: "remote:mac-2:/p" });
});
