// Splat PLY parsing and projection for the Model library 3D tab (row 2716, specs/native-idol-image-to-splat-row2716.md, "Viewer").
// Run with: pnpm exec tsx --test packages/shared/test/splat-ply.row2716.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { projectSplats, readSplatPly } from "../src/splat-ply.ts";

const NAMES = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];

function ply(points: number[][], names = NAMES, format = "binary_little_endian"): Uint8Array {
  const header = `ply\nformat ${format} 1.0\nelement vertex ${points.length}\n${names.map((name) => `property float ${name}\n`).join("")}end_header\n`;
  const head = new TextEncoder().encode(header);
  const body = new DataView(new ArrayBuffer(points.length * names.length * 4));
  points.forEach((values, point) => values.forEach((value, index) => body.setFloat32((point * names.length + index) * 4, value, true)));
  const bytes = new Uint8Array(head.length + body.byteLength);
  bytes.set(head);
  bytes.set(new Uint8Array(body.buffer), head.length);
  return bytes;
}

// Two Gaussians: one at the origin (grey, opacity 0.5), one in front (+z) and to the right (opaque red).
const near = [0.5, 0, 0.25, 0, 0, 0, 1.77, -1.77, -1.77, 4, Math.log(0.02), Math.log(0.01), Math.log(0.01), 1, 0, 0, 0];
const centre = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, Math.log(0.05), Math.log(0.05), Math.log(0.05), 1, 0, 0, 0];

test("a standard splat PLY is read: positions, degree-0 colours, sigmoid opacity, largest scale", () => {
  const cloud = readSplatPly(ply([centre, near]));
  assert.equal(cloud.count, 2);
  assert.deepEqual(Array.from(cloud.positions.slice(3, 6)), [0.5, 0, 0.25]);
  assert.ok(Math.abs(cloud.opacities[0]! - 0.5) < 1e-6);
  assert.ok(cloud.opacities[1]! > 0.98);
  assert.ok(Math.abs(cloud.colours[0]! - 0.5) < 1e-6, "f_dc 0 is mid grey");
  assert.ok(cloud.colours[3]! > 0.99 && cloud.colours[4]! < 0.01, "the near Gaussian is red");
  assert.ok(Math.abs(cloud.radii[1]! - 0.02) < 1e-6);
});

test("projection fits the cloud, keeps the most opaque points and draws far to near", () => {
  const cloud = readSplatPly(ply([centre, near]));
  const discs = projectSplats(cloud, { width: 200, height: 100, yaw: 0, pitch: 0 });
  assert.equal(discs.length, 2);
  assert.equal(discs[1]!.fill.startsWith("rgba(255, 0, 0"), true, "the nearer (+z) Gaussian is drawn last");
  assert.ok(discs[1]!.x > 100 + 40, "x = 0.5 lands near the right edge of the fitted view");
  const one = projectSplats(cloud, { width: 200, height: 100, yaw: 0, pitch: 0, maxPoints: 1 });
  assert.equal(one.length, 1);
  assert.match(one[0]!.fill, /^rgba\(255, 0, 0/u, "the most opaque point is kept");
});

test("other layouts are refused with a reason", () => {
  assert.throws(() => readSplatPly(new TextEncoder().encode("not a ply")), /not a PLY/u);
  assert.throws(() => readSplatPly(ply([centre], NAMES, "ascii")), /binary little-endian/u);
  assert.throws(() => readSplatPly(ply([[0, 0, 0]], ["x", "y", "z"])), /no f_dc_0/u);
  const whole = ply([centre]);
  assert.throws(() => readSplatPly(whole.subarray(0, whole.length - 8)), /shorter than its header/u);
});
