import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactStore } from "../packages/services/src/artifacts/artifactStore.ts";
import { BufferWriter, BufferReader, serialize, deserialize } from "../packages/rpc/src/serialization.ts";

test("artifact version binary response uses actual RPC buffer framing and preserves legacy reads", async t => {
  const directory = await mkdtemp(join(tmpdir(), "artifact-binary-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.alloc(1024 * 1024, 0xa7);
  const path = join(directory, "image.png"); await writeFile(path, bytes);
  const store = createArtifactStore({ rootDir: join(directory, "objects") });
  const captured = await store.captureVersion({ taskId: "task", path });
  const request = { taskId: "task", artifactId: captured.artifact.artifactId, versionHash: captured.version.hash };
  const binary = await store.readVersion({ ...request, encoding: "binary-v1" });
  assert.ok(Array.isArray(binary), "requested binary response must avoid object/base64 payloads");
  assert.ok(binary[1][0]![2] instanceof Uint8Array);
  assert.deepEqual(Buffer.from(binary[1][0]![2]), bytes);
  const writer = new BufferWriter(); serialize(writer, binary); const wire = writer.buffer;
  assert.ok(wire.byteLength < bytes.length + 1024, "wire overhead is metadata, not 4/3 base64 expansion");
  const decoded = deserialize(new BufferReader(wire));
  assert.deepEqual(Buffer.from(decoded[1][0][2]), bytes);
  const { createQueuePair } = await import("../packages/rpc/src/protocol.ts");
  const { ChannelClient } = await import("../packages/rpc/src/channelClient.ts");
  const { ChannelServer } = await import("../packages/rpc/src/channelServer.ts");
  const [clientProtocol, serverProtocol] = createQueuePair();
  const client = new ChannelClient(clientProtocol); const server = new ChannelServer(serverProtocol, "artifact-test");
  t.after(() => { client.dispose(); server.dispose(); });
  server.registerChannel("artifact", { call: async (_context, command, args) => {
    assert.equal(command, "readVersion"); return store.readVersion(args);
  }, listen: () => { throw new Error("No event in this proof"); } });
  const throughChannel = await client.getChannel("artifact").call("readVersion", { ...request, encoding: "binary-v1" });
  assert.deepEqual(Buffer.from(throughChannel[1][0][2]), bytes);

  const legacy = await store.readVersion(request);
  assert.deepEqual(Buffer.from(legacy.files[0]!.dataBase64, "base64"), bytes);
  assert.equal(binary[0].encryptedAtRest, legacy.encryptedAtRest);
  await assert.rejects(store.readVersion({ ...request, encoding: "unexpected" } as never), /encoding/u);
  await assert.rejects(store.readVersion({ ...request, versionHash: "a".repeat(64), encoding: "binary-v1" }), /Unknown artifact version/u);
});

test("artifact pane accepts binary bytes without copying and legacy replies without a retry", async () => {
  const { artifactVersionBytes, artifactImageDataUrl } = await import("../packages/ui/src/artifacts/artifactVersionBytes.ts");
  const metadata = { artifactId: "id", versionHash: "a".repeat(64), entry: "page.html", encryptedAtRest: true };
  const data = new TextEncoder().encode("<h1>version</h1>");
  const binary = artifactVersionBytes([metadata, [["page.html", "text/html", data]]]);
  assert.equal(binary.files[0]!.data, data);
  assert.equal(binary.encryptedAtRest, true);
  const legacy = artifactVersionBytes({ ...metadata, files: [{ path: "page.html", mediaType: "text/html", dataBase64: Buffer.from(data).toString("base64") }] });
  assert.deepEqual(legacy, binary);
  assert.equal(artifactImageDataUrl("image/png", new Uint8Array([1, 2, 3])), "data:image/png;base64,AQID");
  for (const bad of [[metadata, [["../escape", "text/html", data]]], [metadata, [["page.html", "text/html", { 0: 1 }]]],
    [{ ...metadata, encryptedAtRest: "yes" }, [["page.html", "text/html", data]]], [metadata, []],
    [metadata, [["page.html", "text/html", data], ["page.html", "text/html", data]]]]) {
    assert.throws(() => artifactVersionBytes(bad), /Invalid|missing/u);
  }
});

test("sealed artifact bytes retain encryption posture and reject damaged objects in binary mode", async t => {
  const { randomBytes } = await import("node:crypto");
  const { readFile, readdir } = await import("node:fs/promises");
  const { artifactFileAad, sealArtifactFile, openSealedArtifactFile } = await import("../packages/services/src/encryptedStorage/artifactEnvelope.ts");
  const directory = await mkdtemp(join(tmpdir(), "artifact-binary-sealed-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = { keyId: "1234567890abcdef", key: randomBytes(32) };
  const cipher = { scope: "artifacts" as const, encryptsNow: async () => true,
    encode: async (path: string, data: Uint8Array) => sealArtifactFile(key, artifactFileAad("artifacts", path), data),
    decode: async (path: string, data: Uint8Array) => openSealedArtifactFile("artifacts", key, artifactFileAad("artifacts", path), data) };
  const path = join(directory, "page.html"); await writeFile(path, "<h1>sealed version</h1>");
  const root = join(directory, "store"); const store = createArtifactStore({ rootDir: root, cipher });
  const captured = await store.captureVersion({ taskId: "task", path });
  const request = { taskId: "task", artifactId: captured.artifact.artifactId, versionHash: captured.version.hash, encoding: "binary-v1" as const };
  const content = await store.readVersion(request); assert.ok(Array.isArray(content));
  assert.equal(content[0].encryptedAtRest, true); assert.equal(Buffer.from(content[1][0]![2]).toString(), "<h1>sealed version</h1>");
  const objects = join(root, "task", "objects"); const file = join(objects, (await readdir(objects))[0]!);
  const stored = await readFile(file); assert.ok(!stored.includes(Buffer.from("sealed version")));
  stored[stored.length - 1] ^= 1; await writeFile(file, stored);
  await assert.rejects(store.readVersion(request), /damaged|locked|corrupt/u);
});
