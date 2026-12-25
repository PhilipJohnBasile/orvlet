import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import {
  extractCdnCandidates,
  extractRelativeReferences,
  normalizeRelativeReference,
} from "../src/artifacts/artifactReferences.js";

async function withDirs(run: (dirs: { root: string; work: string; store: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-store-"));
  const work = join(root, "workspace");
  await mkdir(work, { recursive: true });
  try {
    await run({ root, work, store: join(root, "store") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("capture stores a version once and dedupes unchanged content", async () => {
  await withDirs(async ({ work, store }) => {
    let clock = 1_000;
    const artifacts = createArtifactStore({ rootDir: store, now: () => clock++ });
    const page = join(work, "chart.html");
    await writeFile(page, "<h1>v1</h1>");
    const first = await artifacts.captureVersion({ taskId: "task-1", path: page });
    assert.equal(first.created, true);
    assert.equal(first.artifact.kind, "html");
    assert.equal(first.artifact.taskKey, "task-1");
    const again = await artifacts.captureVersion({ taskId: "task-1", path: page });
    assert.equal(again.created, false);
    assert.equal(again.version.hash, first.version.hash);
    await writeFile(page, "<h1>v2</h1>");
    const second = await artifacts.captureVersion({ taskId: "task-1", path: page });
    assert.equal(second.created, true);
    assert.notEqual(second.version.hash, first.version.hash);
    const versions = await artifacts.listVersions({ taskId: "task-1", artifactId: first.artifact.artifactId });
    assert.deepEqual(versions.map((version) => version.hash), [second.version.hash, first.version.hash]);
    // Content-addressed objects: two versions, two objects.
    assert.equal((await readdir(join(store, "task-1", "objects"))).length, 2);
    const content = await artifacts.readVersion({
      taskId: "task-1",
      artifactId: first.artifact.artifactId,
      versionHash: first.version.hash,
    });
    assert.equal(Buffer.from(content.files[0]!.dataBase64, "base64").toString(), "<h1>v1</h1>");
  });
});

test("assets are captured only when they resolve inside the artifact's directory", async () => {
  await withDirs(async ({ root, work, store }) => {
    const artifacts = createArtifactStore({ rootDir: store });
    await mkdir(join(work, "img"));
    await writeFile(join(work, "img", "a.png"), "png");
    await writeFile(join(work, "style.css"), "body{}");
    await writeFile(join(root, "secret.txt"), "secret");
    await symlink(join(root, "secret.txt"), join(work, "link.txt"));
    await writeFile(
      join(work, "page.html"),
      `<link rel="stylesheet" href="./style.css"><img src="img/a.png"><img src="../secret.txt">
       <img src="/etc/passwd"><img src="link.txt"><script src="https://cdn.example.com/x.js"></script>`,
    );
    const captured = await artifacts.captureVersion({ taskId: "t", path: join(work, "page.html") });
    const content = await artifacts.readVersion({
      taskId: "t",
      artifactId: captured.artifact.artifactId,
      versionHash: captured.version.hash,
    });
    assert.deepEqual(content.files.map((file) => file.path).sort(), ["img/a.png", "page.html", "style.css"]);
  });
});

test("restore writes the version back and records a restore entry without rewriting history", async () => {
  await withDirs(async ({ work, store }) => {
    let clock = 5_000;
    const artifacts = createArtifactStore({ rootDir: store, now: () => clock++ });
    const path = join(work, "notes.md");
    await writeFile(path, "# one");
    const one = await artifacts.captureVersion({ taskId: "t", path });
    await writeFile(path, "# two");
    await artifacts.captureVersion({ taskId: "t", path });
    const restored = await artifacts.restoreVersion({
      taskId: "t",
      artifactId: one.artifact.artifactId,
      versionHash: one.version.hash,
    });
    assert.equal(await readFile(path, "utf8"), "# one");
    assert.equal(restored.version.source, "restore");
    assert.equal(restored.version.hash, one.version.hash);
    const versions = await artifacts.listVersions({ taskId: "t", artifactId: one.artifact.artifactId });
    assert.equal(versions.length, 3);
    // The restored file captures to the same hash: no new version.
    assert.equal((await artifacts.captureVersion({ taskId: "t", path })).created, false);
    await assert.rejects(
      artifacts.restoreVersion({ taskId: "t", artifactId: one.artifact.artifactId, versionHash: "0".repeat(64) }),
      /Unknown artifact version/,
    );
  });
});

test("stars, CDN approvals and thumbnails are validated metadata", async () => {
  await withDirs(async ({ work, store }) => {
    const artifacts = createArtifactStore({ rootDir: store });
    const path = join(work, "chart.html");
    const cdn = "https://cdn.jsdelivr.net/npm/chart.js@4.5.0/dist/chart.umd.js";
    await writeFile(path, `<script src="${cdn}" integrity="sha384-abc+/="></script><script src="https://x.test/a.js"></script>`);
    const { artifact } = await artifacts.captureVersion({ taskId: "t", path });
    assert.deepEqual(artifact.cdnCandidates.map((candidate) => candidate.url), [cdn]);
    assert.deepEqual(artifact.approvedCdnUrls, []);
    const approved = await artifacts.setApprovedCdnUrls({
      taskId: "t",
      artifactId: artifact.artifactId,
      urls: [cdn, "https://x.test/a.js"],
    });
    assert.deepEqual(approved.approvedCdnUrls, [cdn]);
    const starred = await artifacts.setStarred({ taskId: "t", artifactId: artifact.artifactId, starred: true });
    assert.equal(starred.starred, true);
    await assert.rejects(
      artifacts.setThumbnail({ taskId: "t", artifactId: artifact.artifactId, pngBase64: "bm90IGEgcG5n" }),
      /Invalid artifact thumbnail/,
    );
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]).toString("base64");
    await artifacts.setThumbnail({ taskId: "t", artifactId: artifact.artifactId, pngBase64: png });
    assert.equal((await artifacts.readThumbnail({ taskId: "t", artifactId: artifact.artifactId })).pngBase64, png);
  });
});

test("limits, unsupported files and a corrupt index are handled without data loss", async () => {
  await withDirs(async ({ work, store }) => {
    const warnings: string[] = [];
    const artifacts = createArtifactStore({ rootDir: store, onWarning: (message) => warnings.push(message) });
    await writeFile(join(work, "big.svg"), Buffer.alloc(5 * 1024 * 1024 + 1, 32));
    await assert.rejects(artifacts.captureVersion({ taskId: "t", path: join(work, "big.svg") }), /5 MiB/);
    await writeFile(join(work, "a.exe"), "x");
    await assert.rejects(artifacts.captureVersion({ taskId: "t", path: join(work, "a.exe") }), /cannot be opened/);
    await assert.rejects(artifacts.captureVersion({ taskId: "t", path: "relative.html" }), /absolute/);
    await mkdir(join(store, "t"), { recursive: true });
    await writeFile(join(store, "t", "index.json"), "{not json");
    await writeFile(join(work, "ok.svg"), "<svg/>");
    await artifacts.captureVersion({ taskId: "t", path: join(work, "ok.svg") });
    assert.equal(warnings.length, 1);
    assert.ok((await readdir(join(store, "t"))).some((name) => name.startsWith("index.json.corrupt-")));
  });
});

test("a finished call's result is not kept alive by the per-task queue", async () => {
  // The queue used to keep the last promise of every task forever, and with it the last result
  // (up to 20 MiB of version data per task).
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  await withDirs(async ({ work, store }) => {
    const artifacts = createArtifactStore({ rootDir: store });
    const page = join(work, "big.html");
    await writeFile(page, `<p>${"x".repeat(1024 * 1024)}</p>`);
    const captured = await artifacts.captureVersion({ taskId: "task-gc", path: page });
    let content: object | undefined = await artifacts.readVersion({
      taskId: "task-gc",
      artifactId: captured.artifact.artifactId,
      versionHash: captured.version.hash,
    });
    const ref = new WeakRef(content);
    content = undefined;
    for (let attempt = 0; attempt < 5 && ref.deref(); attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      gc();
    }
    assert.equal(ref.deref(), undefined);
  });
});

test("two stores on the same data folder (two windows' Hosts) do not lose each other's index changes", async () => {
  await withDirs(async ({ work, store }) => {
    const first = createArtifactStore({ rootDir: store });
    const second = createArtifactStore({ rootDir: store });
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const page = join(work, `page-${index}.html`);
      await writeFile(page, `<p>${index}</p>`);
      ids.push((await first.captureVersion({ taskId: "shared", path: page })).artifact.artifactId);
    }
    await Promise.all(
      ids.map((artifactId, index) =>
        (index % 2 === 0 ? first : second).setStarred({ taskId: "shared", artifactId, starred: true }),
      ),
    );
    const listed = await first.listArtifacts({ taskId: "shared" });
    assert.deepEqual(
      listed.filter((artifact) => artifact.starred).map((artifact) => artifact.artifactId).sort(),
      [...ids].sort(),
    );
  });
});

test("reference scanning keeps only safe relative paths", () => {
  assert.equal(normalizeRelativeReference("./a/b.png?x=1#y"), "a/b.png");
  assert.equal(normalizeRelativeReference("../x.png"), null);
  assert.equal(normalizeRelativeReference("a/../../x.png"), null);
  assert.equal(normalizeRelativeReference("/abs.png"), null);
  assert.equal(normalizeRelativeReference("https://x.test/a.png"), null);
  assert.equal(normalizeRelativeReference("data:image/png;base64,AA"), null);
  assert.deepEqual(extractRelativeReferences("markdown", "![a](img/a.png) [doc](other.md)"), ["img/a.png", "other.md"]);
  assert.deepEqual(extractCdnCandidates('<script src="http://x.test/a.js" integrity="sha384-a"></script>'), []);
});
