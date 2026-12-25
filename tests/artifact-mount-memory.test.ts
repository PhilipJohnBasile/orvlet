// Run with: pnpm exec tsx --test tests/artifact-mount-memory.test.ts
// Memory-only mounts for versions encrypted at rest (specs/encrypted-storage.md, "Temporary plaintext
// copies"; specs/artifacts.md): Main serves them without writing a plaintext copy under the mount
// root, removes an earlier disk copy of the version, offers no file for Open in browser, and drops
// the least recently mounted ones beyond its byte bound.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalArtifactManifestJson } from "../packages/shared/src/artifacts.js";
import { ArtifactMountStore } from "../packages/desktop/src/main/artifacts/artifactMountStore.js";
import { createArtifactProtocolHandler } from "../packages/desktop/src/main/artifacts/artifactProtocolHandler.js";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function version(text: string) {
  const files = [
    { path: "index.html", data: new TextEncoder().encode(`<h1>${text}</h1><img src="a.svg">`) },
    { path: "a.svg", data: new TextEncoder().encode(`<svg><text>${text}</text></svg>`) },
  ];
  const versionHash = sha(
    canonicalArtifactManifestJson({
      entry: "index.html",
      files: files.map((file) => ({ path: file.path, sha256: sha(file.data), size: file.data.byteLength })),
    }),
  );
  return { scopeKey: "task-1", versionHash, entry: "index.html", files };
}

async function withStore(maxBytes: number | undefined, run: (store: ArtifactMountStore, mounts: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-memory-mounts-"));
  const mounts = join(root, "mounts");
  const store = new ArtifactMountStore(mounts, maxBytes);
  await store.reset();
  try {
    await run(store, mounts);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(path)));
    else out.push(path);
  }
  return out;
}

test("a memory-only mount is served without a copy on disk and has no file to open elsewhere", async () => {
  await withStore(undefined, async (store, mounts) => {
    const request = version("secret-pangolin");
    const mounted = await store.mount({ ...request, memoryOnly: true });
    assert.deepEqual(await filesUnder(mounts), [], "nothing is written under the mount root");
    const handler = createArtifactProtocolHandler(store);
    const response = await handler({ url: mounted.url });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /secret-pangolin/u);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const asset = await handler({ url: mounted.url.replace(/index\.html$/u, "a.svg") });
    assert.equal(asset.status, 200);
    assert.equal((await handler({ url: mounted.url.replace(/index\.html$/u, "missing.svg") })).status, 404);
    const resolved = await store.resolve(mounted.url);
    assert.equal(resolved?.filePath, null, "Open in browser has no plaintext file to open");
  });
});

test("a memory-only mount removes an earlier disk copy of the same version", async () => {
  await withStore(undefined, async (store, mounts) => {
    const request = version("earlier-disk-copy");
    const disk = await store.mount(request);
    assert.ok((await filesUnder(mounts)).length > 0);
    assert.equal(typeof (await store.resolve(disk.url))?.filePath, "string");
    const memory = await store.mount({ ...request, memoryOnly: true });
    assert.equal(memory.url, disk.url);
    assert.deepEqual(await filesUnder(mounts), [], "the plaintext disk copy is gone");
    assert.match(await (await createArtifactProtocolHandler(store)({ url: memory.url })).text(), /earlier-disk-copy/u);
    assert.equal((await store.resolve(memory.url))?.filePath, null);
  });
});

test("a memory-only mount removes the plaintext disk copies of every task and live artifact opened before encryption", async () => {
  await withStore(undefined, async (store, mounts) => {
    const older = await store.mount(version("opened-before-turn-on"));
    const other = await store.mount({ ...version("other-task-a"), scopeKey: "task-2" });
    const third = await store.mount({ ...version("other-task-b"), scopeKey: "task-3" });
    const live = await store.mount({ ...version("live-artifact"), scopeKey: "task-4", live: { artifactId: "a".repeat(24) } });
    const remote = await store.mount({ ...version("remote-task"), scopeKey: "remote-1", remoteWorkspace: true });
    const mcp = await store.mountMcpApp({ workspaceKey: "w", serverName: "srv", resourceUri: "ui://x", html: "<p>mcp-app</p>" });
    assert.ok((await filesUnder(mounts)).length >= 12);
    await store.mount({ ...version("opened-after-turn-on"), memoryOnly: true });
    const left = (await filesUnder(mounts)).join("\n");
    for (const [name, text] of [["older", "opened-before-turn-on"], ["task-2", "other-task-a"], ["task-3", "other-task-b"], ["live", "live-artifact"]] as const) {
      assert.equal(left.includes(text), false, name);
    }
    for (const url of [older.url, other.url, third.url, live.url]) {
      assert.equal(await store.resolve(url), null, `the removed copy is no longer served: ${url}`);
    }
    for (const dir of await readdir(mounts)) {
      for (const entry of await readdir(join(mounts, dir))) {
        for (const file of await filesUnder(join(mounts, dir, entry))) {
          const text = await readFile(file, "utf8");
          assert.doesNotMatch(text, /opened-before-turn-on|other-task-a|other-task-b|live-artifact/u, file);
        }
      }
    }
    assert.equal(typeof (await store.resolve(remote.url))?.filePath, "string", "a remote workspace's mount stays");
    assert.equal(typeof (await store.resolve(mcp.url))?.filePath, "string", "an MCP App mount stays");
  });
});

test("memory-only mounts beyond the byte bound drop the least recently mounted first", async () => {
  const size = version("x0").files.reduce((total, file) => total + file.data.byteLength, 0);
  await withStore(size * 2 + 4, async (store) => {
    const first = await store.mount({ ...version("x1"), memoryOnly: true });
    const second = await store.mount({ ...version("x2"), memoryOnly: true });
    // Mounting the first again makes it the most recent.
    await store.mount({ ...version("x1"), memoryOnly: true });
    const third = await store.mount({ ...version("x3"), memoryOnly: true });
    assert.ok(await store.resolve(first.url), "recently mounted stays");
    assert.equal(await store.resolve(second.url), null, "least recently mounted is dropped");
    assert.ok(await store.resolve(third.url));
  });
});
