// Run with: pnpm exec tsx --test packages/ui/test/plySplat.row2716.test.ts
// Row 2716: the PLY reader and projector behind the 3D splat preview. The fixture is a colourful torus
// (576 ASCII vertices); a binary little-endian PLY proves the second format.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { isSplatPreviewPath } from "../src/lib/codeViewer.js";
import { parsePlySplat, projectSplat, paintSplatFrame } from "../src/lib/plySplat.js";

const fixture = resolve(import.meta.dirname, "../../../tests/fixtures/splat.row2716.ply");

test("the fixture splat parses with its colours and bounds", () => {
  const cloud = parsePlySplat(new Uint8Array(readFileSync(fixture)));
  assert.equal(cloud.count, 576);
  assert.equal(cloud.total, 576);
  assert.equal(cloud.points.length, 576 * 3);
  assert.equal(cloud.colors.length, 576 * 3);
  assert.ok(cloud.bounds.max[0] > 0.8 && cloud.bounds.min[0] < -0.8);
  assert.ok(cloud.bounds.max[1] <= 0.26 && cloud.bounds.min[1] >= -0.26);
  assert.ok(cloud.points.some((value) => value > 0.4) && cloud.points.some((value) => value < -0.4));
  const first = Array.from(cloud.colors.subarray(0, 3));
  assert.ok(first[0] > 200 && first[1] > 100 && first[2] > 100, `first colour ${first}`);
});

test("a binary little-endian PLY reads the same vertices", () => {
  const header = "ply\nformat binary_little_endian 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n";
  const headerBytes = new TextEncoder().encode(header);
  const bytes = new Uint8Array(headerBytes.length + 2 * 15);
  bytes.set(headerBytes);
  const view = new DataView(bytes.buffer, headerBytes.length);
  const write = (at: number, x: number, y: number, z: number, r: number, g: number, b: number) => {
    view.setFloat32(at, x, true); view.setFloat32(at + 4, y, true); view.setFloat32(at + 8, z, true);
    view.setUint8(at + 12, r); view.setUint8(at + 13, g); view.setUint8(at + 14, b);
  };
  write(0, -1, 0, 0, 255, 0, 0);
  write(15, 1, 0, 0, 0, 0, 255);
  const cloud = parsePlySplat(bytes);
  assert.equal(cloud.count, 2);
  assert.deepEqual(Array.from(cloud.colors), [255, 0, 0, 0, 0, 255]);
  assert.deepEqual(cloud.bounds, { min: [-1, 0, 0], max: [1, 0, 0] });
});

test("3DGS f_dc colour becomes a visible byte when red/green/blue are absent", () => {
  const header = "ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float f_dc_0\nproperty float f_dc_1\nproperty float f_dc_2\nend_header\n0 0 0 0.5 -0.5 0\n";
  const cloud = parsePlySplat(new TextEncoder().encode(header));
  assert.equal(cloud.count, 1);
  assert.ok(cloud.colors[0]! > 150, "positive DC is red");
  assert.ok(cloud.colors[1]! < 100, "negative DC is dark green");
  assert.ok(cloud.colors[2]! >= 120 && cloud.colors[2]! <= 140, "zero DC is mid grey");
});

test("projection centres the cloud and responds to rotation and zoom", () => {
  const points = new Float32Array([0.5, 0, 0, 0, 0.5, 0]);
  const plain = projectSplat(points, { rotationX: 0, rotationY: 0, zoom: 1, width: 100, height: 100 });
  assert.equal(Math.round(plain[0]!), 71);
  assert.equal(Math.round(plain[1]!), 50);
  const zoomed = projectSplat(points, { rotationX: 0, rotationY: 0, zoom: 2, width: 100, height: 100 });
  assert.ok(zoomed[0]! > plain[0]!, "zoom moves the point further from the centre");
  const turned = projectSplat(points, { rotationX: 0, rotationY: Math.PI / 2, zoom: 1, width: 100, height: 100 });
  assert.ok(Math.abs(turned[0]! - 50) < 1, "a quarter turn puts the x-axis point on the centre line");
});

test("the splat frame is opaque at both pixel densities and blends the nearer sample last", () => {
  const header = [
    "ply", "format ascii 1.0", "element vertex 2", "property float x", "property float y", "property float z",
    "property uchar red", "property uchar green", "property uchar blue", "property float opacity", "end_header",
    "0 0 1 255 0 0 0", "0 0 -1 0 0 255 100",
  ].join("\n");
  const cloud = parsePlySplat(new TextEncoder().encode(header));
  assert.equal(cloud.opacities[0], 0.5);
  for (const ratio of [1, 2]) {
    const width = 96 * ratio;
    const data = new Uint8ClampedArray(width * width * 4);
    const view = { width, height: width, rotationX: 0, rotationY: 0, zoom: 1, ratio };
    paintSplatFrame(cloud, view, data);
    const at = (width * (width / 2) + width / 2) * 4;
    assert.deepEqual(Array.from(data.slice(at, at + 4)), [128, 0, 128, 255]);
    assert.deepEqual(Array.from(data.slice(-4)), [11, 16, 22, 255]);
    paintSplatFrame(cloud, { ...view, rotationY: Math.PI }, data);
    assert.deepEqual(Array.from(data.slice(at, at + 4)), [0, 0, 255, 255]);
  }
});

test("untrusted PLY counts and unsupported layouts fail before allocating a frame", () => {
  const ply = (count: string, extra = "") => new TextEncoder().encode(
    `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\nproperty float x\nproperty float y\nproperty float z\n${extra}end_header\n`,
  );
  for (const count of ["-1", "0.2", "NaN", "Infinity", "40000"]) assert.throws(() => parsePlySplat(ply(count)));
  assert.throws(() => parsePlySplat(ply("1", "property list uchar int bad\n")), /list/iu);
});

test("only .ply files open in the splat preview", () => {
  assert.equal(isSplatPreviewPath("/tmp/model.ply"), true);
  assert.equal(isSplatPreviewPath("/tmp/MODEL.PLY"), true);
  assert.equal(isSplatPreviewPath("/tmp/model.ply.bak"), false);
  assert.equal(isSplatPreviewPath("/tmp/model.png"), false);
});
