// Run with: pnpm exec tsx --test packages/shared/test/engine-image-rows2652-2654.test.ts
// Rows 2652 (alpha PNG), 2653 (structured JSON caption) and 2654 (Kandinsky 6 / SANA-WM listing):
// pure contracts only. No engine, no weights.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateSync, inflateSync } from "node:zlib";

import {
  buildCaptionPrompt,
  describeImageTransparency,
  engineImageOptionsSchema,
  listPlannedImageFamilies,
  pngAlphaInfo,
  readEngineImageOptions,
  readStructuredCaption,
  seeThroughShare,
  unsupportedPipelineClass,
  validateCaption,
  type CaptionSchema,
  type PlannedFamilyModel,
} from "../src/index.js";

const GIB = 1024 ** 3;

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
/** A real PNG: colour type 6 (RGBA) or 2 (RGB), one scanline per row, filter 0. */
function makePng(width: number, height: number, colorType: 2 | 6, pixel: (x: number, y: number) => number[]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const channels = colorType === 6 ? 4 : 3;
  const raw = Buffer.alloc(height * (1 + width * channels));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * channels);
    for (let x = 0; x < width; x += 1) pixel(x, y).slice(0, channels).forEach((value, c) => { raw[row + 1 + x * channels + c] = value; });
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
/** Decodes an 8-bit RGBA, filter-0 PNG made by `makePng` and returns the alpha plane's see-through share. */
function decodedShare(png: Buffer, width: number, height: number): number {
  let offset = 8;
  const idat: Buffer[] = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    if (png.toString("latin1", offset + 4, offset + 8) === "IDAT") idat.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rgba: number[] = [];
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width * 4; x += 1) rgba.push(raw[y * (1 + width * 4) + 1 + x]!);
  return seeThroughShare(rgba);
}

describe("row 2652: alpha PNG", () => {
  const disc = (x: number, y: number) => ((x - 8) ** 2 + (y - 8) ** 2 <= 36 ? [200, 30, 30, 255] : [0, 0, 0, 0]);
  const rgba = makePng(16, 16, 6, disc);
  const rgb = makePng(16, 16, 2, () => [10, 20, 30]);

  it("reads the colour type from the header", () => {
    const info = pngAlphaInfo(new Uint8Array(rgba))!;
    assert.equal(info.colorType, 6);
    assert.equal(info.hasAlphaChannel, true);
    assert.equal(info.canBeTransparent, true);
    const opaque = pngAlphaInfo(new Uint8Array(rgb))!;
    assert.equal(opaque.hasAlphaChannel, false);
    assert.equal(opaque.canBeTransparent, false);
    assert.equal(pngAlphaInfo(new Uint8Array([1, 2, 3])), undefined);
  });

  it("sees a tRNS colour key on an RGB PNG", () => {
    const ihdr = Buffer.from(rgb.subarray(16, 29));
    const withKey = Buffer.concat([rgb.subarray(0, 8), chunk("IHDR", ihdr), chunk("tRNS", Buffer.from([0, 1, 0, 2, 0, 3])), rgb.subarray(33)]);
    assert.equal(pngAlphaInfo(new Uint8Array(withKey))!.hasTransparencyChunk, true);
  });

  it("copying the file (what Save… does) keeps the alpha channel byte for byte", () => {
    const directory = mkdtempSync(join(tmpdir(), "orvlet-alpha-"));
    try {
      const original = join(directory, "image-20261031-120000-0123abcd.png");
      const saved = join(directory, "exported.png");
      writeFileSync(original, rgba);
      copyFileSync(original, saved);
      const copy = readFileSync(saved);
      assert.ok(copy.equals(rgba));
      assert.equal(pngAlphaInfo(new Uint8Array(copy))!.hasAlphaChannel, true);
      const share = decodedShare(copy, 16, 16);
      assert.ok(share > 0.4 && share < 0.8, `decoded alpha plane has see-through pixels (${share})`);
      assert.equal(decodedShare(makePng(4, 4, 6, () => [1, 2, 3, 255]), 4, 4), 0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("describes the alpha channel without claiming transparency it did not measure", () => {
    const info = pngAlphaInfo(new Uint8Array(rgba));
    assert.equal(describeImageTransparency(info), "Has an alpha channel");
    assert.equal(describeImageTransparency(info, 0), "Alpha channel, fully opaque");
    assert.equal(describeImageTransparency(info, 0.55), "Transparent: 55% of pixels see-through");
    assert.equal(describeImageTransparency(pngAlphaInfo(new Uint8Array(rgb))), undefined);
  });

  it("a model's transparency flag is only what the engine reports", () => {
    const base = { family: "x", familyName: "X", nativeWidth: 512, nativeHeight: 512, sizeMultiple: 8, minSide: 256, maxSide: 2048, maxPixels: 4194304,
      maxImages: 4, defaultSteps: 4, maxSteps: 50, guidance: false, negativePrompt: false, editing: false, control: false };
    assert.equal(readEngineImageOptions({ imageOptions: base })!.transparency, undefined);
    assert.equal(readEngineImageOptions({ imageOptions: { ...base, transparency: true } })!.transparency, true);
  });
});

const CAPTION: CaptionSchema = {
  type: "object",
  required: ["short_description", "objects"],
  properties: {
    short_description: { type: "string", title: "Short description", maxLength: 400 },
    objects: {
      type: "array", minItems: 1, maxItems: 3,
      items: {
        type: "object", required: ["description"],
        properties: {
          description: { type: "string" },
          location: { type: "string", enum: ["left", "center", "right"] },
          relative_size: { type: "string", enum: ["small", "medium", "large"] },
        },
      },
    },
    style_medium: { type: "string", enum: ["photograph", "painting", "3d render"] },
    lighting: { type: "object", properties: { conditions: { type: "string" }, shadows: { type: "string" } } },
    aesthetics: { type: "object", properties: { aspect_ratio: { type: "number", minimum: 0.25, maximum: 4 }, hdr: { type: "boolean" } } },
  },
};
const OPTIONS = { format: "json" as const, schema: CAPTION, maxCharacters: 600 };

describe("row 2653: structured JSON caption", () => {
  it("builds compact JSON from a filled form and drops empty optional fields", () => {
    const built = buildCaptionPrompt(OPTIONS, {
      short_description: "  A fox in snow ", style_medium: "photograph",
      objects: [{ description: "a red fox", location: "center", relative_size: "" }, { description: "" }],
      lighting: { conditions: "", shadows: "" }, aesthetics: { aspect_ratio: 1.5 },
    });
    assert.ok(built.ok);
    assert.equal(built.prompt, '{"short_description":"A fox in snow","objects":[{"description":"a red fox","location":"center"}],"style_medium":"photograph","aesthetics":{"aspect_ratio":1.5}}');
    assert.deepEqual(JSON.parse(built.prompt), built.value);
  });

  it("names each problem with its path", () => {
    const built = buildCaptionPrompt(OPTIONS, {
      short_description: "", objects: [{ description: "x", location: "up" }, {}, {}, {}], style_medium: "sketch",
      aesthetics: { aspect_ratio: 9 },
    });
    assert.ok(!built.ok);
    const byPath = Object.fromEntries(built.problems.map((problem) => [problem.path, problem.message]));
    assert.match(byPath["short_description"]!, /Short description is required/u);
    assert.match(byPath["objects[0].location"]!, /must be one of: left, center, right/u);
    assert.match(byPath["style_medium"]!, /must be one of: photograph, painting, 3d render/u);
    assert.match(byPath["aesthetics.aspect_ratio"]!, /at most 4/u);
  });

  it("refuses a field the model's schema does not have, a list that is too long, and wrong types", () => {
    const problems = validateCaption(CAPTION, {
      short_description: "x", extra: 1, objects: [{ description: "a" }, { description: "b" }, { description: "c" }, { description: "d" }],
      aesthetics: { hdr: "yes", aspect_ratio: "wide" },
    });
    const messages = problems.map((problem) => `${problem.path}: ${problem.message}`);
    assert.ok(messages.some((message) => message.startsWith('extra: "extra" is not a field')));
    assert.ok(messages.some((message) => message.startsWith("objects: ") && /at most 3 entries/u.test(message)));
    assert.ok(messages.some((message) => message.startsWith("aesthetics.hdr: ") && /true or false/u.test(message)));
    assert.ok(messages.some((message) => message.startsWith("aesthetics.aspect_ratio: ") && /must be a number/u.test(message)));
  });

  it("refuses JSON longer than the model takes", () => {
    const built = buildCaptionPrompt({ ...OPTIONS, maxCharacters: 40 }, { short_description: "a".repeat(60), objects: [{ description: "x" }] });
    assert.ok(!built.ok);
    assert.match(built.problems.at(-1)!.message, /at most 40/u);
  });

  it("the schema rides in the engine's imageOptions; a malformed one drops only the form", () => {
    const base = { family: "x", familyName: "X", nativeWidth: 512, nativeHeight: 512, sizeMultiple: 8, minSide: 256, maxSide: 2048, maxPixels: 4194304,
      maxImages: 4, defaultSteps: 4, maxSteps: 50, guidance: false, negativePrompt: false, editing: false, control: false };
    const good = readEngineImageOptions({ imageOptions: { ...base, structuredCaption: OPTIONS } })!;
    assert.equal(good.structuredCaption!.schema.properties!["objects"]!.type, "array");
    assert.ok(readStructuredCaption(good));
    const bad = readEngineImageOptions({ imageOptions: { ...base, structuredCaption: { format: "json", schema: { type: "array" } } } })!;
    assert.equal(bad.structuredCaption, undefined);
    assert.equal(bad.familyName, "X", "the other options survive");
    assert.equal(engineImageOptionsSchema.safeParse({ ...base, structuredCaption: "yes" }).success, true);
  });
});

describe("row 2654: Kandinsky 6 and SANA-WM listing", () => {
  const model = (patch: Partial<PlannedFamilyModel>): PlannedFamilyModel => ({
    id: "m", name: "m", kind: "unsupported", sizeBytes: 0, readiness: "", ...patch,
  });
  it("lists both families with no checkpoint and no fit verdict", () => {
    const rows = listPlannedImageFamilies([], 64 * GIB);
    assert.deepEqual(rows.map((row) => [row.family.name, row.state, row.runnable]), [["Kandinsky 6", "not-on-this-mac", false], ["SANA-WM", "not-on-this-mac", false]]);
    assert.equal(rows[0]!.fit, undefined);
    assert.match(rows[0]!.testImageBlocker!, /No checkpoint is placed/u);
  });

  it("recognises a placed folder from the engine's pipeline class and gives a fit verdict from its size", () => {
    const rows = listPlannedImageFamilies([
      model({ id: "a", name: "kandinsky-6-lite", sizeBytes: 12 * GIB, readiness: "Kandinsky6Pipeline is not an image pipeline the Orvlet Engine implements (FLUX.1, FLUX.2 Klein and Stable Diffusion 1.x/2.x are)." }),
      model({ id: "b", name: "sana-wm-1.6b", sizeBytes: 100 * GIB, readiness: "SanaWMPipeline is not an image pipeline the Orvlet Engine implements (FLUX.1)." }),
    ], 32 * GIB);
    assert.equal(rows[0]!.state, "placed");
    assert.equal(rows[0]!.fit!.level, "fits");
    assert.equal(rows[1]!.fit!.level, "too-large");
    assert.equal(rows[0]!.runnable, false);
    assert.match(rows[0]!.summary, /no Kandinsky 6 pipeline yet/u);
  });

  it("is runnable only when the engine reports an image model of that family", () => {
    const rows = listPlannedImageFamilies([model({ id: "k", name: "k", kind: "image", sizeBytes: 8 * GIB, imageOptions: { family: "kandinsky-6" } })], 64 * GIB);
    assert.equal(rows[0]!.runnable, true);
    assert.equal(rows[0]!.testImageBlocker, undefined);
    assert.equal(rows[1]!.runnable, false);
  });

  it("does not match unrelated models, and reads the unsupported class from the readiness sentence", () => {
    assert.equal(listPlannedImageFamilies([model({ readiness: "StableDiffusionXLPipeline is not an image pipeline the Orvlet Engine implements (x)." })], GIB)[0]!.state, "not-on-this-mac");
    assert.equal(unsupportedPipelineClass("SanaWMPipeline is not an image pipeline the Orvlet Engine implements (x)."), "SanaWMPipeline");
    assert.equal(unsupportedPipelineClass("The unet folder is missing."), undefined);
  });
});
