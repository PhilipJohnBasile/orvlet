// Run with: pnpm exec tsx --test tests/scenes3d-app-surface.row567.test.ts
// Row 567, the 3D panel (specs/orvlet-engine-row567-3d-generation.md, "3D panel"): the service call to
// POST /v1/3d/generations, Main's scenes3d folder confinement and gallery, and the GLB reader and
// projection the panel's viewer draws from.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { engineScene3dRequestSchema, projectScene3d, readGlbScene } from "../packages/shared/src/engine-scenes3d.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { createEngineScenes3dHandler } from "../packages/desktop/src/main/orvletEngineScene3dFiles.ts";

const SCENE_ID = "scene-20261024-120000-0123abcd.glb";

/** A GLB of one unit cube node (translation, scale, color) with outward counter-clockwise faces. */
function cubeGlb(options: { translation?: number[]; scale?: number[]; color?: number[] } = {}): Uint8Array {
  const positions = new Float32Array([
    -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, -0.5,
    -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
  ]);
  const indices = new Uint16Array([4, 5, 6, 4, 6, 7, 1, 0, 3, 1, 3, 2, 5, 1, 2, 5, 2, 6, 0, 4, 7, 0, 7, 3, 7, 6, 2, 7, 2, 3, 0, 1, 5, 0, 5, 4]);
  const bin = new Uint8Array(96 + 72);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), 96);
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ name: "Test cube", nodes: [0] }],
    nodes: [{ name: "cube", mesh: 0, translation: options.translation ?? [0, 0, 0], scale: options.scale ?? [1, 1, 1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, mode: 4 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: options.color ?? [1, 0, 0, 1] } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 96 },
      { buffer: 0, byteOffset: 96, byteLength: 72 },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  let json = new TextEncoder().encode(JSON.stringify(gltf));
  const pad = (4 - (json.length % 4)) % 4;
  json = new Uint8Array([...json, ...Array.from({ length: pad }, () => 0x20)]);
  const total = 12 + 8 + json.length + 8 + bin.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  view.setUint32(20 + json.length, bin.length, true);
  view.setUint32(24 + json.length, 0x004e4942, true);
  out.set(bin, 28 + json.length);
  return out;
}

test("row 567: the service asks the engine for a url scene and keeps only the engine-chosen name", async () => {
  const calls: { url: string; body: unknown; auth: string | null }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") });
    if (url.endsWith("/models")) {
      return Response.json({ data: [{ id: "chat-a", capabilities: ["chat", "3d_generation"] }, { id: "sd", capabilities: ["images"] }] });
    }
    return Response.json({
      created: 1,
      model: "chat-a",
      format: "glb",
      data: [{ url: `file:///state/scenes3d/${SCENE_ID}`, path: `/state/scenes3d/${SCENE_ID}` }],
      timings: { generation_seconds: 2.5 },
    });
  }) as unknown as typeof fetch;
  const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: "http://127.0.0.1:1234/v1", token: "t" }), fetch: fakeFetch });
  assert.deepEqual(await media.scene3dModels(), ["chat-a"]);
  const result = await media.generateScene3d({ model: " chat-a ", prompt: " a red cube " });
  assert.deepEqual(result, { model: "chat-a", created: 1, fileName: SCENE_ID, seconds: 2.5 });
  const generation = calls.find((call) => call.url.endsWith("/3d/generations"));
  assert.equal(generation?.url, "http://127.0.0.1:1234/v1/3d/generations");
  assert.deepEqual(generation?.body, { model: "chat-a", prompt: "a red cube", response_format: "url" });
  assert.equal(generation?.auth, "Bearer t");

  const badName = createOrvletEngineMediaService({
    endpoint: async () => ({ baseUrl: "http://127.0.0.1:1234/v1", token: "t" }),
    fetch: (async () => Response.json({ created: 1, model: "m", format: "glb", data: [{ path: "/state/scenes3d/../../etc/passwd" }] })) as unknown as typeof fetch,
  });
  await assert.rejects(badName.generateScene3d({ model: "m", prompt: "x" }), /name Orvlet does not recognize/);
  await assert.rejects(media.generateScene3d({ model: "m", prompt: "   " }), /1–4000 characters/);
  const remote = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: "http://192.168.1.2:1234/v1", token: "t" }), fetch: fakeFetch });
  await assert.rejects(remote.generateScene3d({ model: "m", prompt: "x" }), /not a loopback/);
});

test("row 567: Main generates, lists, reads and reveals only engine scenes inside scenes3d", async () => {
  const root = await mkdtemp(join(tmpdir(), "row567-"));
  try {
    const folder = join(root, "scenes3d");
    await mkdir(folder);
    const revealed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const media = {
      scene3dModels: async () => ["chat-a"],
      generateScene3d: async () => {
        await gate;
        await writeFile(join(folder, SCENE_ID), cubeGlb());
        return { model: "chat-a", created: 1, fileName: SCENE_ID, seconds: 1.5 };
      },
    };
    const handle = createEngineScenes3dHandler(media, () => folder, (path) => revealed.push(path));
    assert.deepEqual(await handle(1, { action: "models" }), { ok: true, action: "models", models: ["chat-a"] });
    const first = handle(1, { action: "generate", model: "chat-a", prompt: "a red cube" });
    const second = await handle(1, { action: "generate", model: "chat-a", prompt: "again" });
    assert.deepEqual(second, { ok: false, message: "A 3D scene is already being generated in this window." });
    release();
    const generated = await first;
    assert.equal(generated.ok && generated.action === "generate" && generated.scene.id, SCENE_ID);
    assert.equal(generated.ok && generated.action === "generate" && generated.scene.prompt, "a red cube");
    const listed = await handle(1, { action: "list" });
    assert.equal(listed.ok && listed.action === "list" && listed.scenes.map((scene) => scene.id).join(), SCENE_ID);
    const read = await handle(1, { action: "read", id: SCENE_ID });
    assert.ok(read.ok && read.action === "read");
    const scene = readGlbScene(new Uint8Array(Buffer.from(read.glbBase64, "base64")));
    assert.equal(scene.title, "Test cube");
    assert.equal(scene.triangleCount, 12);
    assert.deepEqual(await handle(1, { action: "reveal", id: SCENE_ID }), { ok: true, action: "reveal" });
    assert.deepEqual(revealed, [join(folder, SCENE_ID)]);

    // Anything that is not an engine scene name, or a link, is refused.
    assert.equal((await handle(1, { action: "read", id: "../setting.json" })).ok, false);
    const linked = "scene-20261024-120001-0123abce.glb";
    await writeFile(join(root, "outside.glb"), cubeGlb());
    await symlink(join(root, "outside.glb"), join(folder, linked));
    const linkedRead = await handle(1, { action: "read", id: linked });
    assert.equal(linkedRead.ok, false);
    assert.equal(engineScene3dRequestSchema.safeParse({ action: "generate", model: "m", prompt: "x", path: "/tmp" }).success, false);
    // The engine saving nothing is reported, not invented.
    const empty = createEngineScenes3dHandler(
      { scene3dModels: async () => [], generateScene3d: async () => ({ model: "m", created: 1, fileName: "scene-20261024-120002-0123abcf.glb", seconds: null }) },
      () => folder,
      () => {},
    );
    assert.deepEqual(await empty(2, { action: "generate", model: "m", prompt: "x" }), { ok: false, message: "The Orvlet Engine did not save the scene in its 3D folder." });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 567: the viewer reads node transforms and colors and draws only front faces", () => {
  const scene = readGlbScene(cubeGlb({ translation: [2, 0, 0], scale: [2, 1, 1], color: [0, 0, 1, 1] }));
  assert.equal(scene.meshes.length, 1);
  assert.equal(scene.vertexCount, 8);
  assert.deepEqual(Array.from(scene.meshes[0]!.positions.slice(0, 3)), [1, -0.5, -0.5]);
  assert.deepEqual(scene.meshes[0]!.color, [0, 0, 1, 1]);
  const triangles = projectScene3d(readGlbScene(cubeGlb()), { width: 400, height: 300, yaw: 0.6, pitch: 0.4 });
  // Three faces of a cube face the eye from an oblique view; all of them lie in front of its center.
  assert.equal(triangles.length, 6);
  const centerDepth = Math.hypot(1, 1, 1) / 2 * 3;
  assert.ok(triangles.every((triangle) => triangle.depth < centerDepth), "only near (front) faces are drawn");
  assert.ok(triangles.every((triangle) => triangle.points.every(Number.isFinite)));
  assert.match(triangles[0]!.fill, /^rgb\(\d+, 0, 0\)$/u);

  assert.throws(() => readGlbScene(new Uint8Array(40)), /not a glTF 2.0 binary/);
  const truncated = cubeGlb().slice(0, 100);
  assert.throws(() => readGlbScene(truncated), /length does not match|out of bounds/);
});
