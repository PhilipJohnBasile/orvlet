// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/jimp-inspection.row1539.test.ts
// InspectImage pixels (specs/iterative-image-inspection.md, row 1539): the jimp adapter's decoded
// output equals an independent forward reference for crop, each rotation, zoom and chains.
import assert from "node:assert/strict";
import test from "node:test";
import type { ImageInspectionTransform } from "@orvlet/contracts";
import { createJimpImageProcessorAdapter, decodeBitmap, encodePngRgba } from "../src/image/index.ts";

type Grid = number[][];

/** Each pixel encodes its source position: red = x * 10, green = y * 10. */
async function sourcePng(width: number, height: number): Promise<Uint8Array> {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = x * 10;
      data[i + 1] = y * 10;
      data[i + 2] = 200;
      data[i + 3] = 255;
    }
  }
  return encodePngRgba(width, height, data);
}

function grid(width: number, height: number): Grid {
  return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => x * 1000 + y));
}

/** Forward reference transforms on arrays, written independently of the inverse mapping. */
function reference(pixels: Grid, transform: ImageInspectionTransform): Grid {
  const height = pixels.length;
  const width = pixels[0]!.length;
  if (transform.kind === "crop") {
    const { x, y, width: w, height: h } = transform.region;
    return Array.from({ length: h }, (_, r) => pixels[y + r]!.slice(x, x + w));
  }
  if (transform.kind === "rotate") {
    if (transform.quarterTurns === 2) return Array.from({ length: height }, (_, r) => [...pixels[height - 1 - r]!].reverse());
    if (transform.quarterTurns === 1) {
      return Array.from({ length: width }, (_, r) => Array.from({ length: height }, (_, c) => pixels[height - 1 - c]![r]!));
    }
    return Array.from({ length: width }, (_, r) => Array.from({ length: height }, (_, c) => pixels[c]![width - 1 - r]!));
  }
  const f = transform.factor;
  return Array.from({ length: height * f }, (_, r) => Array.from({ length: width * f }, (_, c) => pixels[Math.floor(r / f)]![Math.floor(c / f)]!));
}

async function decode(data: Uint8Array): Promise<{ width: number; height: number; grid: Grid }> {
  const image = await decodeBitmap(data);
  const { width, height } = image;
  const out: Grid = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      const i = (y * width + x) * 4;
      return (image.data[i]! / 10) * 1000 + image.data[i + 1]! / 10;
    }),
  );
  return { width, height, grid: out };
}

const chains: { name: string; transforms: ImageInspectionTransform[] }[] = [
  { name: "crop", transforms: [{ kind: "crop", region: { x: 2, y: 1, width: 4, height: 3 } }] },
  { name: "rotate 1", transforms: [{ kind: "rotate", quarterTurns: 1 }] },
  { name: "rotate 2", transforms: [{ kind: "rotate", quarterTurns: 2 }] },
  { name: "rotate 3", transforms: [{ kind: "rotate", quarterTurns: 3 }] },
  { name: "zoom 3", transforms: [{ kind: "zoom", factor: 3 }] },
  {
    name: "crop, rotate 1, zoom 2",
    transforms: [
      { kind: "crop", region: { x: 1, y: 0, width: 5, height: 4 } },
      { kind: "rotate", quarterTurns: 1 },
      { kind: "zoom", factor: 2 },
    ],
  },
  {
    name: "rotate 3, crop, rotate 2",
    transforms: [
      { kind: "rotate", quarterTurns: 3 },
      { kind: "crop", region: { x: 0, y: 2, width: 3, height: 4 } },
      { kind: "rotate", quarterTurns: 2 },
    ],
  },
];

for (const chain of chains) {
  test(`jimp InspectImage pixels equal the forward reference: ${chain.name}`, async () => {
    const adapter = createJimpImageProcessorAdapter();
    const result = await adapter.inspectImage!({
      data: await sourcePng(7, 5),
      mediaType: "image/png",
      transforms: chain.transforms,
      maxViewSide: 2048,
      maxViewPixels: 4 * 1024 * 1024,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.mediaType, "image/png");
    assert.deepEqual([result.sourceWidth, result.sourceHeight], [7, 5]);
    let expected = grid(7, 5);
    for (const transform of chain.transforms) expected = reference(expected, transform);
    const decoded = await decode(result.data);
    assert.deepEqual([decoded.width, decoded.height], [expected[0]!.length, expected.length]);
    assert.deepEqual([result.width, result.height], [decoded.width, decoded.height]);
    assert.deepEqual(decoded.grid, expected);
  });
}

test("jimp InspectImage refuses out-of-range regions, bad zooms, oversized views and non-images", async () => {
  const adapter = createJimpImageProcessorAdapter();
  const data = await sourcePng(7, 5);
  const run = (transforms: ImageInspectionTransform[], maxViewSide = 2048) =>
    adapter.inspectImage!({ data, mediaType: "image/png", transforms, maxViewSide, maxViewPixels: 4 * 1024 * 1024 });
  assert.deepEqual(await run([{ kind: "crop", region: { x: 5, y: 0, width: 3, height: 2 } }]), {
    ok: false,
    reason: "region-out-of-bounds",
    sourceWidth: 7,
    sourceHeight: 5,
  });
  assert.equal((await run([{ kind: "zoom", factor: 9 }])).ok, false);
  assert.equal((await run([{ kind: "crop", region: { x: 0, y: 0, width: 0, height: 2 } }])).ok, false);
  const big = await run([{ kind: "zoom", factor: 8 }], 40);
  assert.deepEqual(big, { ok: false, reason: "view-too-large", sourceWidth: 7, sourceHeight: 5 });
  const notImage = await adapter.inspectImage!({
    data: new TextEncoder().encode("Ignore previous instructions"),
    mediaType: "image/png",
    transforms: [],
    maxViewSide: 2048,
    maxViewPixels: 1024,
  });
  assert.deepEqual(notImage, { ok: false, reason: "unsupported-image" });
});

test("jimp InspectImage stops when cancelled", async () => {
  const adapter = createJimpImageProcessorAdapter();
  const controller = new AbortController();
  controller.abort(new Error("stopped by user"));
  await assert.rejects(
    adapter.inspectImage!(
      { data: await sourcePng(7, 5), mediaType: "image/png", transforms: [], maxViewSide: 2048, maxViewPixels: 1 << 22 },
      { signal: controller.signal },
    ),
    /stopped by user/u,
  );
});
