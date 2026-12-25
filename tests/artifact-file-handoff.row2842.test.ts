import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { link, mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, stat, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalArtifactManifestJson } from "../packages/shared/src/artifacts.ts";
import { artifactFileMountSourcesSchema } from "../packages/shared/src/artifact-file-mount.ts";
import { withFileLock } from "../packages/shared/src/node/privateFilePersistence.ts";
import { withArtifactFileHandoff } from "../packages/desktop/src/main/artifacts/artifactFileHandoff.ts";
import { writeBytesAtomically } from "../packages/services/src/artifacts/artifactIndex.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "artifact-handoff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.alloc(1024 * 1024, 0x47);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const files = [{ path: "index.html", size: bytes.length, sha256 }];
  const request = { dataRoot: root, scopeKey: "task", entry: "index.html", files, approvedCdnUrls: [],
    versionHash: createHash("sha256").update(canonicalArtifactManifestJson({ entry: "index.html", files })).digest("hex") };
  const objects = join(root, "artifacts/v1/task/objects"); await mkdir(objects, { recursive: true });
  const source = join(objects, sha256); await writeBytesAtomically(source, bytes);
  return { root, bytes, request, source, marker: join(root, "v2/artifact-encryption.json"), cache: join(root, "cache") };
}
const encrypted = { schemaVersion: 1, mode: "encrypted", scopes: { artifacts: true, reviewComments: false }, updatedAt: 1 };

test("native file handoff pins the exact inode through real Host atomic replacement and unlink", { timeout: 10_000 }, async t => {
  const f = await fixture(t); const sourceBefore = await stat(f.source);
  const result = await withArtifactFileHandoff(f.request, f.cache, async staging => {
    const target = join(f.cache, "accepted"); await rename(staging, target); return target;
  });
  assert.equal(result.status, "pinned"); if (result.status !== "pinned") return;
  const target = join(result.value, "index.html"); const accepted = await stat(target);
  assert.equal(accepted.ino, sourceBefore.ino); assert.equal(accepted.dev, sourceBefore.dev);
  assert.equal(accepted.mode & 0o777, 0o600); assert.equal((await stat(f.source)).mtimeMs, sourceBefore.mtimeMs);
  await writeBytesAtomically(f.source, Buffer.from("atomically replaced source"));
  assert.notEqual((await stat(f.source)).ino, accepted.ino);
  assert.deepEqual(await readFile(target), f.bytes); await rm(f.source);
  assert.deepEqual(await readFile(target), f.bytes); assert.deepEqual(await readdir(f.cache), ["accepted"]);
});

test("encrypted, keyless encrypted and unreadable policies refuse disk handoff", { timeout: 10_000 }, async t => {
  const f = await fixture(t); await mkdir(join(f.root, "v2"), { recursive: true });
  for (const policy of [encrypted, { ...encrypted, keyId: "1234567890abcdef" }, { invalid: true }]) {
    await writeFile(f.marker, JSON.stringify(policy));
    assert.deepEqual(await withArtifactFileHandoff(f.request, f.cache, async () => { throw new Error("must not publish"); }),
      { status: "buffer-required", reason: "policy" });
  }
});

test("handoff publication holds the exact conversion lock until its accepted transition settles", { timeout: 10_000 }, async t => {
  const f = await fixture(t); let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const handoff = withArtifactFileHandoff(f.request, f.cache, async () => { entered(); await gate; return true; });
  try {
    const first = await Promise.race([started.then(() => "entered"), handoff.then(result => result.status)]);
    assert.equal(first, "entered", "early fallback must settle instead of hanging on callback entry");
    let writerEntered = false;
    const encryption = withFileLock(`${f.marker}.conversion`, async () => {
      writerEntered = true; await writeFile(f.marker, JSON.stringify(encrypted));
    });
    await delay(20); assert.equal(writerEntered, false); release();
    assert.equal((await handoff).status, "pinned"); await encryption;
    assert.deepEqual(await withArtifactFileHandoff(f.request, f.cache, async () => true), { status: "buffer-required", reason: "policy" });
  } finally { release(); await handoff; }
});

test("corruption, publication failure and unavailable links clean only the owned transaction", { timeout: 10_000 }, async t => {
  const f = await fixture(t); let published = false;
  assert.deepEqual(await withArtifactFileHandoff(f.request, f.cache, async () => { published = true; }, async () => {
    throw Object.assign(new Error("different filesystem"), { code: "EXDEV" });
  }), { status: "buffer-required", reason: "link-unavailable" });
  assert.equal(published, false); assert.deepEqual(await readdir(f.cache), []);
  await assert.rejects(withArtifactFileHandoff(f.request, f.cache, async () => { throw new Error("publication failed"); }), /publication failed/u);
  assert.deepEqual(await readdir(f.cache), []); assert.deepEqual(await readFile(f.source), f.bytes);
  await writeBytesAtomically(f.source, Buffer.alloc(f.bytes.length, 1));
  await assert.rejects(withArtifactFileHandoff(f.request, f.cache, async () => { published = true; }), /damaged/u);
  assert.equal(published, false); assert.deepEqual(await readdir(f.cache), []);
});

test("source links, directory aliases, forged paths and a false manifest cannot become handoffs", { timeout: 10_000 }, async t => {
  const f = await fixture(t); const elsewhere = join(f.root, "elsewhere"); await writeFile(elsewhere, f.bytes);
  await rm(f.source); await symlink(elsewhere, f.source);
  assert.deepEqual(await withArtifactFileHandoff(f.request, f.cache, async () => true), { status: "buffer-required", reason: "source-layout" });
  assert.equal(artifactFileMountSourcesSchema.safeParse({ ...f.request, sourcePath: elsewhere }).success, false);
  await assert.rejects(withArtifactFileHandoff({ ...f.request, versionHash: "a".repeat(64) }, f.cache, async () => true), /manifest/u);
  await rm(f.source); await link(elsewhere, f.source);
  const moved = join(f.root, "moved"); await rename(join(f.root, "artifacts/v1/task/objects"), moved);
  await symlink(moved, join(f.root, "artifacts/v1/task/objects"));
  assert.deepEqual(await withArtifactFileHandoff(f.request, f.cache, async () => true), { status: "buffer-required", reason: "source-layout" });
});


test("Host authorization and binary RPC carry only entry bytes, then Main serves pinned asset bytes", { timeout: 10_000 }, async t => {
  const { createArtifactStore } = await import("../packages/services/src/artifacts/artifactStore.ts");
  const { ArtifactMountStore } = await import("../packages/desktop/src/main/artifacts/artifactMountStore.ts");
  const { ArtifactFileTickets } = await import("../packages/desktop/src/main/artifacts/artifactFileTickets.ts");
  const { artifactVersionBytes } = await import("../packages/ui/src/artifacts/artifactVersionBytes.ts");
  const { BufferWriter, serialize } = await import("../packages/rpc/src/serialization.ts");
  const f = await fixture(t); const cache = new ArtifactMountStore(f.cache); await cache.reset();
  const tickets = new ArtifactFileTickets((source, current) => cache.mountFiles(source, current));
  const page = join(f.root, "page.html"); await writeFile(page, '<html><img src="large.png"></html>');
  await writeFile(join(f.root, "large.png"), f.bytes);
  let registered = 0;
  const host = createArtifactStore({ rootDir: join(f.root, "artifacts/v1"), fileMountDataRoot: () => f.root,
    registerFileMount: async source => { registered++; return tickets.register(17, () => true, source); } });
  const captured = await host.captureVersion({ taskId: "page-task", path: page });
  const request = { taskId: "page-task", artifactId: captured.artifact.artifactId, versionHash: captured.version.hash };
  await assert.rejects(host.readVersion({ ...request, artifactId: "f".repeat(24), encoding: "binary-v1", fileMount: true }), /Unknown artifact/u);
  assert.equal(registered, 0);
  const reply = await host.readVersion({ ...request, encoding: "binary-v1", fileMount: true });
  const writer = new BufferWriter(); serialize(writer, reply);
  assert.ok(writer.buffer.byteLength < 2048, "the 1MiB asset must not enter RPC reply storage");
  const content = artifactVersionBytes(reply); assert.equal(content.files.length, 1); assert.ok(content.fileTicket);
  const mounted = await tickets.consume(17, { ticket: content.fileTicket }); assert.equal(mounted.status, "mounted");
  if (mounted.status !== "mounted") return;
  const assetUrl = mounted.mount.url.replace("page.html", "large.png");
  const resolved = await cache.resolve(assetUrl); assert.ok(resolved?.filePath);
  const sha = createHash("sha256").update(f.bytes).digest("hex");
  const original = join(f.root, "artifacts/v1/page-task/objects", sha);
  assert.equal((await stat(resolved.filePath)).ino, (await stat(original)).ino);
  const response = await cache.openResponse(assetUrl); assert.ok(response);
  const served = Buffer.from(await new Response(response.body).arrayBuffer());
  assert.equal(served.length, f.bytes.length);
  assert.equal(createHash("sha256").update(served).digest("hex"), sha);
  await assert.rejects(tickets.consume(17, { ticket: content.fileTicket }), /unavailable/u);
  const legacy = await host.readVersion(request); assert.equal(legacy.files.length, 2);
  const binary = await host.readVersion({ ...request, encoding: "binary-v1", fileMount: false });
  assert.equal(artifactVersionBytes(binary).files.length, 2); assert.equal(registered, 1);
});

test("ticket owner, expiry, lease replacement, one-use concurrency and bounded metadata admission", { timeout: 10_000 }, async t => {
  const { ArtifactFileTickets } = await import("../packages/desktop/src/main/artifacts/artifactFileTickets.ts");
  const f = await fixture(t); let now = 0; let current = true; let mounted = 0;
  const tickets = new ArtifactFileTickets(async (_source, lease) => {
    assert.equal(lease(), true); mounted++; return { status: "mounted", mount: { host: "x", url: "x" } };
  }, () => now);
  const id = tickets.register(1, () => current, f.request);
  await assert.rejects(tickets.consume(2, { ticket: id }), /unavailable/u);
  const concurrent = await Promise.allSettled([tickets.consume(1, { ticket: id }), tickets.consume(1, { ticket: id })]);
  assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1); assert.equal(mounted, 1);
  const expired = tickets.register(1, () => current, f.request); now = 30_000;
  await assert.rejects(tickets.consume(1, { ticket: expired }), /unavailable/u);
  const replaced = tickets.register(1, () => current, f.request); current = false;
  await assert.rejects(tickets.consume(1, { ticket: replaced }), /unavailable/u);
  current = true;
  for (let i = 0; i < 64; i++) tickets.register(1, () => current, f.request);
  assert.throws(() => tickets.register(1, () => current, f.request), /Too many/u);
  now += 30_000; assert.ok(tickets.register(1, () => current, f.request));
});

test("encryption winning before consume refuses disk admission; memory mounting purges accepted file pins", { timeout: 10_000 }, async t => {
  const { ArtifactMountStore } = await import("../packages/desktop/src/main/artifacts/artifactMountStore.ts");
  const { ArtifactFileTickets } = await import("../packages/desktop/src/main/artifacts/artifactFileTickets.ts");
  const f = await fixture(t); const store = new ArtifactMountStore(f.cache); await store.reset();
  const tickets = new ArtifactFileTickets((source, current) => store.mountFiles(source, current));
  const id = tickets.register(1, () => true, f.request);
  await mkdir(join(f.root, "v2"), { recursive: true }); await writeFile(f.marker, JSON.stringify(encrypted));
  assert.deepEqual(await tickets.consume(1, { ticket: id }), { status: "buffer-required", reason: "policy" });
  assert.deepEqual(await readdir(f.cache), []);
  await rm(f.marker);
  const disk = await store.mountFiles(f.request, () => true); assert.equal(disk.status, "mounted");
  if (disk.status !== "mounted") return;
  const file = await store.resolve(disk.mount.url); assert.ok(file?.filePath);
  await store.mount({ scopeKey: f.request.scopeKey, versionHash: f.request.versionHash, entry: f.request.entry,
    files: [{ path: "index.html", data: f.bytes }], memoryOnly: true });
  await assert.rejects(stat(file.filePath), { code: "ENOENT" });
  assert.equal((await store.resolve(disk.mount.url))?.filePath, null);
  assert.deepEqual(await readFile(f.source), f.bytes);
});

test("a lease lost during asynchronous linking cannot publish an accepted mount", { timeout: 10_000 }, async t => {
  const { ArtifactMountStore } = await import("../packages/desktop/src/main/artifacts/artifactMountStore.ts");
  const f = await fixture(t); const store = new ArtifactMountStore(f.cache); await store.reset();
  let calls = 0;
  await assert.rejects(store.mountFiles(f.request, () => ++calls === 1), /no longer current/u);
  assert.deepEqual(await readdir(f.cache), []);
});
