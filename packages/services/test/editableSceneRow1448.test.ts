import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, mkdir, writeFile, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../src/artifacts/designDocuments.js";
import { createWorkspaceTextFileEditor } from "../src/file/workspaceTextFileEdit.js";
import {
  starterEditableScene,
  parseEditableScene,
  sceneJson,
  sceneSvg,
} from "@orvlet/shared/editable-scene";

async function fixture(t: test.TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-scene-1448-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspacePath = join(dir, "project");
  await mkdir(workspacePath);
  const store = withDesignDocuments(
    createArtifactStore({ rootDir: join(dir, "store") }),
    async (params) =>
      params.taskId === "task" &&
      params.workspacePath === workspacePath &&
      params.workspaceIdentity === "remote-project",
  );
  const created = await store.createDesignDocument!({
    taskId: "task",
    workspacePath,
    workspaceIdentity: "remote-project",
    kind: "scene",
  });
  const params = {
    taskId: "task",
    workspacePath,
    workspaceIdentity: "remote-project",
    remoteSessionId: "remote-session",
    artifactId: created.artifact.artifactId,
    versionHash: created.version.hash,
  };
  return { dir, workspacePath, store, created, params };
}
test("normal starter, exact saved export and editable reopen retain objects", async (t) => {
  const f = await fixture(t);
  const prepared = await f.store.prepareSceneExport!(f.params);
  const scene = parseEditableScene(prepared.data);
  assert.deepEqual(scene, starterEditableScene());
  assert.deepEqual(
    scene.elements.map((element) => element.groupIds),
    [["example-group"], ["example-group"]],
  );
  assert.equal(prepared.remoteSessionId, "remote-session");
  const destination = join(f.workspacePath, "reopened.excalidraw");
  await writeFile(destination, prepared.data);
  const editor = createWorkspaceTextFileEditor();
  const current = await editor.read({ workspaceRoot: f.workspacePath, path: destination });
  assert.equal(current.status, "ok");
  if (current.status !== "ok") throw new Error("read failed");
  const reopened = parseEditableScene(current.content);
  reopened.elements[1]!.text = "Edited after reopening";
  reopened.elements[1]!.originalText = "Edited after reopening";
  const written = await editor.write({
    workspaceRoot: f.workspacePath,
    path: destination,
    content: sceneJson(reopened),
    expectedSha256: current.version.sha256,
  });
  assert.equal(written.status, "saved");
  assert.equal(
    parseEditableScene(await readFile(destination, "utf8")).elements[1]!.text,
    "Edited after reopening",
  );
  assert.equal(parseEditableScene(sceneSvg(reopened)).elements[0]!.id, "example-shape");
});
for (const refusal of ["task", "identity", "hash", "disk", "escape"] as const)
  test(`export refuses ${refusal} changes`, async (t) => {
    const f = await fixture(t);
    const params = { ...f.params };
    if (refusal === "task") params.taskId = "other";
    if (refusal === "identity") params.workspaceIdentity = "other-remote-project";
    if (refusal === "hash") params.versionHash = "0".repeat(64);
    if (refusal === "disk")
      await writeFile(
        f.created.path,
        sceneSvg({
          ...starterEditableScene(),
          elements: [{ ...starterEditableScene().elements[0]!, x: 99 }],
        }),
      );
    if (refusal === "escape") {
      const outside = join(f.dir, "outside.svg");
      await writeFile(outside, await readFile(f.created.path));
      await rm(f.created.path);
      await symlink(outside, f.created.path);
    }
    await assert.rejects(f.store.prepareSceneExport!(params));
  });
test("unsupported and malformed content is refused without flattening", () => {
  const original = starterEditableScene();
  assert.throws(() => parseEditableScene(sceneSvg(original).replace("<rect", "<image")));
  assert.throws(() =>
    parseEditableScene(
      JSON.stringify({ ...original, elements: [{ ...original.elements[0], type: "image" }] }),
    ),
  );
  assert.throws(() =>
    parseEditableScene(
      JSON.stringify({ ...original, elements: [original.elements[0], original.elements[0]] }),
    ),
  );
  assert.throws(() => parseEditableScene("{broken"));
  assert.throws(() => parseEditableScene("x".repeat(2 * 1024 * 1024 + 1)));
});

test("shared snapshot extraction preserves selected HTML and decision admission and stale refusal", async (t) => {
  const f = await fixture(t);
  const prototype = join(f.workspacePath, "alternative.html"),
    decision = join(f.workspacePath, "decision.md");
  await writeFile(prototype, "<!doctype html><h1>Chosen alternative</h1>");
  await writeFile(decision, "# Decision\nChoose this one.");
  const a = await f.store.captureVersion({ taskId: "task", path: prototype });
  const d = await f.store.captureVersion({ taskId: "task", path: decision });
  const params = {
    ...f.params,
    artifactId: a.artifact.artifactId,
    versionHash: a.version.hash,
    device: "phone" as const,
    decisionArtifactId: d.artifact.artifactId,
    decisionVersionHash: d.version.hash,
  };
  const selected = await f.store.prepareDesignImplementation!(params);
  assert.equal(selected.prototype.versionHash, a.version.hash);
  assert.equal(selected.decision.versionHash, d.version.hash);
  assert.equal(selected.frame.id, "phone");
  await writeFile(decision, "# Changed decision");
  await assert.rejects(f.store.prepareDesignImplementation!(params));
});

test("supported colors have valid CSS hex lengths, and output budgets cannot produce an unsupported scene", () => {
  for (const color of ["#12345", "#1234567", "#12", "#ggg"]) {
    const scene = starterEditableScene();
    scene.elements[0]!.backgroundColor = color;
    assert.throws(() => sceneJson(scene));
  }
  for (const color of ["#123", "#1234", "#123456", "#12345678", "transparent"]) {
    const scene = starterEditableScene();
    scene.elements[0]!.backgroundColor = color;
    assert.equal(parseEditableScene(sceneSvg(scene)).elements[0]!.backgroundColor, color);
  }
  const scene = starterEditableScene();
  scene.elements = Array.from({ length: 256 }, (_, i) => ({
    ...scene.elements[1]!,
    id: `large-${i}`,
    text: "x".repeat(10_000),
    originalText: "x".repeat(10_000),
  }));
  assert.throws(() => sceneJson(scene), /too large/);
  scene.elements = Array.from({ length: 128 }, (_, i) => ({
    ...starterEditableScene().elements[1]!,
    id: `escaped-${i}`,
    text: "&".repeat(4_000),
    originalText: "&".repeat(4_000),
  }));
  assert.ok(sceneJson(scene).length < 2 * 1024 * 1024);
  assert.throws(() => sceneSvg(scene), /projection is too large/);
});
