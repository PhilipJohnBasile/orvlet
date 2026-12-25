import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectGlb, Model3dError } from "../src/model3d/model3d-command.js";

function glb(doc: unknown): Buffer {
  let json = Buffer.from(JSON.stringify(doc));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "latin1");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + json.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([header, json]);
}

test("inspectGlb counts triangles, materials and textures", () => {
  const report = inspectGlb(
    glb({ meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], accessors: [{ count: 4 }, { count: 6 }], materials: [{}], textures: [{}], images: [{}] }),
  );
  assert.deepEqual([report.meshes, report.triangles, report.vertices, report.materials, report.textures, report.images], [1, 2, 4, 1, 1, 1]);
});

test("inspectGlb refuses a file that is not a GLB", () => {
  assert.throws(() => inspectGlb(Buffer.from("not a glb at all, just text bytes")), Model3dError);
});
