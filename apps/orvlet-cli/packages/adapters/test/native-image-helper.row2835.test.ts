// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/native-image-helper.row2835.test.ts
// Native image helper client (specs/native-image-helper-row2835.md): answer validation, limits kept, jimp fallback.
// The last group runs the real macOS helper when ORVLET_IMAGE_HELPER_PATH names it.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ImageProcessorPort } from "@orvlet/contracts";
import {
  createImageProcessorAdapter,
  createJimpImageProcessorAdapter,
  createNativeImageProcessorAdapter,
  decodeBitmap,
  encodePngRgba,
  removeBackground,
} from "../src/image/index.ts";
import { parseHelperAnswer, parseImageAnswer, readPngSize, resolveImageHelperPath } from "../src/image/native-image-helper.ts";

const png = (data: Buffer) => data.toString("base64");
const goodAnswer = (data: Buffer, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    ok: true, data: png(data), mediaType: "image/jpeg", width: 100, height: 50, originalWidth: 300, originalHeight: 150,
    originalSizeBytes: 5000, transformedSizeBytes: data.byteLength, resized: true, compressed: true, strategy: "jpeg-quality", ...extra,
  });

function fakeHelper(line: string): string {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-image-fake-"));
  const path = join(dir, "helper");
  writeFileSync(path, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${line.replace(/'/g, "'\\''")}'\n`);
  chmodSync(path, 0o755);
  return path;
}

async function noisePng(width: number, height: number): Promise<Buffer> {
  const data = new Uint8Array(width * height * 4);
  let seed = 99;
  for (let i = 0; i < width * height; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    data[i * 4] = seed & 255;
    data[i * 4 + 1] = (seed >>> 8) & 255;
    data[i * 4 + 2] = (seed >>> 16) & 255;
    data[i * 4 + 3] = 255;
  }
  return encodePngRgba(width, height, data);
}

function spyFallback(): { port: ImageProcessorPort; calls: string[] } {
  const calls: string[] = [];
  const real = createJimpImageProcessorAdapter();
  return {
    calls,
    port: {
      inspectImage: (r, o) => (calls.push("inspect"), real.inspectImage(r, o)),
      resizeToFit: (r, o) => (calls.push("resize"), real.resizeToFit(r, o)),
      prepareForModel: (r, o) => (calls.push("prepare"), real.prepareForModel(r, o)),
    },
  };
}

test("helper answers are validated at runtime", () => {
  assert.throws(() => parseHelperAnswer("not json"), /invalid JSON/);
  assert.throws(() => parseHelperAnswer("[]"), /no ok flag/);
  assert.throws(() => parseHelperAnswer('{"ok":false,"code":"too_large","error":"big"}'), (e: Error & { code?: string }) => e.code === "too_large");
  const data = Buffer.from("abc");
  assert.equal(parseImageAnswer(goodAnswer(data)).width, 100);
  assert.throws(() => parseImageAnswer(goodAnswer(data, { width: 0 })), /malformed/);
  assert.throws(() => parseImageAnswer(goodAnswer(data, { width: "100" })), /malformed/);
  assert.throws(() => parseImageAnswer(goodAnswer(data, { transformedSizeBytes: 99 })), /malformed/);
  assert.throws(() => parseImageAnswer(goodAnswer(data, { strategy: 4 })), /malformed/);
});

test("the helper is only used on macOS when the named file is executable", () => {
  assert.equal(resolveImageHelperPath({}, "darwin"), undefined);
  assert.equal(resolveImageHelperPath({ ORVLET_IMAGE_HELPER_PATH: "/nope/orvlet-image" }, "darwin"), undefined);
  const fake = fakeHelper("{}");
  assert.equal(resolveImageHelperPath({ ORVLET_IMAGE_HELPER_PATH: fake }, "darwin"), fake);
  assert.equal(resolveImageHelperPath({ ORVLET_IMAGE_HELPER_PATH: fake }, "linux"), undefined);
  assert.equal(readPngSize(new Uint8Array(30)), undefined);
});

test("without a helper the jimp adapter is used", async () => {
  const adapter = createImageProcessorAdapter({ env: {}, platform: "darwin" });
  const source = await noisePng(64, 32);
  const result = await adapter.prepareForModel({ data: source, mediaType: "image/png", maxDimension: 2000, maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000 });
  assert.equal(result.strategy, "original");
});

test("a helper answer that breaks the byte budget is discarded and jimp decides", async () => {
  const { port, calls } = spyFallback();
  const big = Buffer.alloc(4000, 7);
  const adapter = createNativeImageProcessorAdapter({ helperPath: fakeHelper(goodAnswer(big)), fallback: port });
  const source = await noisePng(300, 150);
  const result = await adapter.prepareForModel({ data: source, mediaType: "image/png", maxDimension: 100, maxBase64Bytes: 3000, maxRawBytes: 2000 });
  assert.deepEqual(calls, ["prepare"]);
  assert.ok(result.transformedSizeBytes <= 2000);
  assert.ok((result.width ?? 0) <= 100 && (result.height ?? 0) <= 100);
});

test("a helper answer that exceeds maxDimension falls back for resize", async () => {
  const { port, calls } = spyFallback();
  const adapter = createNativeImageProcessorAdapter({ helperPath: fakeHelper(goodAnswer(Buffer.alloc(10, 1), { width: 500, height: 400 })), fallback: port });
  const result = await adapter.resizeToFit({ data: await noisePng(300, 150), mediaType: "image/png", maxDimension: 100 });
  assert.deepEqual(calls, ["resize"]);
  assert.equal(Math.max(result.width ?? 0, result.height ?? 0), 100);
});

test("a malformed or missing helper falls back; invalid requests and empty input still throw", async () => {
  const { port, calls } = spyFallback();
  const garbage = createNativeImageProcessorAdapter({ helperPath: fakeHelper("garbage"), fallback: port });
  const source = await noisePng(64, 32);
  await garbage.prepareForModel({ data: source, mediaType: "image/png", maxDimension: 2000, maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000 });
  const missing = createNativeImageProcessorAdapter({ helperPath: "/nope/helper", fallback: port });
  await missing.prepareForModel({ data: source, mediaType: "image/png", maxDimension: 2000, maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000 });
  assert.deepEqual(calls, ["prepare", "prepare"]);
  await assert.rejects(garbage.prepareForModel({ data: source, mediaType: "image/png", maxDimension: 0, maxBase64Bytes: 1, maxRawBytes: 1 }), /maxDimension/);
  await assert.rejects(garbage.prepareForModel({ data: new Uint8Array(0), mediaType: "image/png", maxDimension: 10, maxBase64Bytes: 1, maxRawBytes: 1 }), /empty/);
});

test("webp and unknown media types never reach the helper", async () => {
  const { port, calls } = spyFallback();
  const adapter = createNativeImageProcessorAdapter({ helperPath: "/nope/helper", fallback: port });
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(20)]);
  const result = await adapter.prepareForModel({ data: webp, mediaType: "image/webp", maxDimension: 100, maxBase64Bytes: 5000, maxRawBytes: 5000 });
  assert.equal(result.mediaType, "image/webp");
  assert.deepEqual(calls, ["prepare"]);
});

test("background removal without a usable helper keeps the uniform-background behavior", async () => {
  const rgba = new Uint8Array(20 * 20 * 4).fill(255);
  for (let y = 5; y < 15; y += 1) {
    for (let x = 5; x < 15; x += 1) {
      const i = (y * 20 + x) * 4;
      rgba[i] = 0xc8;
      rgba[i + 1] = 0x1e;
      rgba[i + 2] = 0x1e;
      rgba[i + 3] = 0xff;
    }
  }
  const out = await removeBackground(new Uint8Array(encodePngRgba(20, 20, rgba)), { env: {} });
  const decoded = await decodeBitmap(out);
  assert.equal(decoded.data[3], 0);
});

const realHelper = resolveImageHelperPath(process.env);
test("the real helper keeps the size and byte limits", { skip: realHelper ? false : "ORVLET_IMAGE_HELPER_PATH not set" }, async () => {
  const adapter = createImageProcessorAdapter();
  const source = await noisePng(1500, 1000);
  const request = { data: source, mediaType: "image/png", maxDimension: 800, maxBase64Bytes: 400_000, maxRawBytes: 250_000 };
  const result = await adapter.prepareForModel(request);
  assert.ok(result.transformedSizeBytes <= 250_000);
  assert.ok(Math.ceil(result.data.byteLength / 3) * 4 <= 400_000);
  assert.ok((result.width ?? 0) <= 800 && (result.height ?? 0) <= 800);
  const decoded = await decodeBitmap(result.data);
  assert.equal(decoded.width, result.width);
  assert.equal(decoded.height, result.height);
  const resized = await adapter.resizeToFit({ data: source, mediaType: "image/png", maxDimension: 500 });
  assert.equal(resized.width, 500);
  assert.equal(resized.height, 333);
});
