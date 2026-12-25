// Run with: pnpm exec tsx --test packages/services/test/visualArtifactRow1850.test.ts
// Row 1850 (specs/inline-visualization.md, "Keep a visual"): Save as artifact turns an inline chart
// into a persistent, versioned artifact in the task's own project, never overwriting a file.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../src/artifacts/designDocuments.js";
import { visualArtifactStem } from "../src/artifacts/visualArtifactFile.js";

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-visual-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project);
  const store = withDesignDocuments(createArtifactStore({ rootDir: join(base, "artifacts") }), async (params) => params.taskId !== "stranger");
  return { base, project, store };
}

const html = '<!doctype html><html><head><title>Sales</title></head><body><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="></body></html>';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';

test("the chart is written under artifacts/, captured as version 1 and listed for the task", async (t) => {
  const { project, store } = await fixture(t);
  const saved = await store.createVisualArtifact!({ taskId: "task-1", workspacePath: project, title: "Sales by quarter", format: "html", content: html });
  assert.equal(saved.path, join(project, "artifacts", "Sales-by-quarter.html"));
  assert.equal(await readFile(saved.path, "utf8"), html);
  assert.equal(saved.artifact.kind, "html");
  assert.equal(saved.created, true);
  const versions = await store.listVersions({ taskId: "task-1", artifactId: saved.artifact.artifactId });
  assert.equal(versions.length, 1);
  assert.deepEqual((await store.listArtifacts({ taskId: "task-1" })).map((artifact) => artifact.path), [saved.path]);
});

test("a later edit of the file becomes a second version of the same artifact", async (t) => {
  const { project, store } = await fixture(t);
  const saved = await store.createVisualArtifact!({ taskId: "task-1", workspacePath: project, title: "Chart", format: "html", content: html });
  await writeFile(saved.path, html.replace("Sales", "Revenue"));
  const again = await store.captureVersion({ taskId: "task-1", path: saved.path });
  assert.equal(again.artifact.artifactId, saved.artifact.artifactId);
  assert.equal((await store.listVersions({ taskId: "task-1", artifactId: saved.artifact.artifactId })).length, 2);
});

test("saving the same title again never overwrites the first file", async (t) => {
  const { project, store } = await fixture(t);
  const first = await store.createVisualArtifact!({ taskId: "task-1", workspacePath: project, title: "Chart", format: "svg", content: svg });
  const second = await store.createVisualArtifact!({ taskId: "task-1", workspacePath: project, title: "Chart", format: "svg", content: svg.replace("10", "20") });
  assert.equal(first.path, join(project, "artifacts", "Chart.svg"));
  assert.equal(second.path, join(project, "artifacts", "Chart-2.svg"));
  assert.equal(await readFile(first.path, "utf8"), svg);
});

test("other tasks' projects, relative folders, linked folders and bad content are refused", async (t) => {
  const { base, project, store } = await fixture(t);
  await assert.rejects(store.createVisualArtifact!({ taskId: "stranger", workspacePath: project, title: "x", format: "html", content: html }), /does not belong/);
  await assert.rejects(store.createVisualArtifact!({ taskId: "t", workspacePath: "project", title: "x", format: "html", content: html }), /project folder/);
  await assert.rejects(store.createVisualArtifact!({ taskId: "t", workspacePath: project, title: "x", format: "exe" as never, content: html }), /SVG or HTML/);
  await assert.rejects(store.createVisualArtifact!({ taskId: "t", workspacePath: project, title: "x", format: "svg", content: "not svg" }), /not an SVG/);
  await assert.rejects(store.createVisualArtifact!({ taskId: "t", workspacePath: project, title: "x", format: "html", content: "" }), /empty/);
  const outside = join(base, "outside");
  await mkdir(outside);
  await symlink(outside, join(project, "artifacts"));
  await assert.rejects(store.createVisualArtifact!({ taskId: "t", workspacePath: project, title: "x", format: "html", content: html }), /link/);
});

test("titles become safe file stems", () => {
  assert.equal(visualArtifactStem("../../etc/passwd"), "etcpasswd");
  assert.equal(visualArtifactStem("  Q3 / Revenue: 2026  "), "Q3-Revenue-2026");
  assert.equal(visualArtifactStem(""), "visual");
  assert.equal(visualArtifactStem("...."), "visual");
});
