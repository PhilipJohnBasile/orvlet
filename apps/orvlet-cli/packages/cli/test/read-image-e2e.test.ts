// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/read-image-e2e.test.ts
// The model opens a local image (view_image): Read on a PNG in the built `orvlet exec` (scripted
// model on 127.0.0.1 that accepts images, isolated home). The image reaches the next model request as
// an image part; a large image is scaled down to the 2000-pixel limit first; the text result names
// the dimensions. Needs the CLI bundle built.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A solid-color RGB PNG of the given size. */
function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

type Part = { type?: string; text?: string; image_url?: { url?: string } };

function imageParts(body: Record<string, unknown>): Part[] {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  return messages.flatMap((message) =>
    Array.isArray(message.content) ? (message.content as Part[]).filter((part) => part.type === "image_url") : [],
  );
}

function pngSize(dataUrl: string): { width: number; height: number; mime: string } {
  const [meta, base64] = dataUrl.split(",", 2) as [string, string];
  const bytes = Buffer.from(base64, "base64");
  const mime = /^data:([^;]+)/u.exec(meta)?.[1] ?? "";
  if (mime === "image/png") return { mime, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  return { mime, width: -1, height: -1 };
}

test("Read on a PNG sends the image to the model, scaled to the limit when large", async () => {
  const model = await startFakeModel([
    { toolCall: { name: "Read", arguments: { file_path: "small.png" } } },
    { toolCall: { name: "Read", arguments: { file_path: "large.png" } } },
    { text: "I see a red square and a large blue image." },
  ]);
  const home = await createIsolatedHome(model.port, {
    contextWindow: 200_000,
    inputFormat: { supportsText: true, supportsImage: true, supportsVideo: false, supportsAudio: false, supportsPdf: false },
  });
  try {
    await writeFile(join(home.workspace, "small.png"), png(4, 3, [255, 0, 0]));
    await writeFile(join(home.workspace, "large.png"), png(3000, 1500, [0, 0, 255]));
    const result = await runCli(["exec", "--cwd", home.workspace, "Describe the images"], { env: home.env, cwd: home.workspace });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(model.turnRequests.length, 3);

    const afterSmall = imageParts(model.turnRequests[1]!);
    assert.equal(afterSmall.length, 1, JSON.stringify(model.turnRequests[1]!.messages).slice(0, 2000));
    const small = pngSize(afterSmall[0]!.image_url!.url!);
    assert.equal(small.mime, "image/png");
    assert.deepEqual([small.width, small.height], [4, 3], "a small image is sent as is");

    const afterLarge = imageParts(model.turnRequests[2]!);
    assert.equal(afterLarge.length, 2, "both images are in the conversation");
    const large = afterLarge[1]!.image_url!.url!;
    const size = pngSize(large);
    if (size.mime === "image/png") {
      assert.ok(size.width <= 2000 && size.height <= 2000, JSON.stringify(size));
      assert.equal(Math.round((size.width / size.height) * 10), 20, "the aspect ratio is kept");
    } else {
      assert.match(size.mime, /^image\/(jpeg|webp)$/u, "a large image may be re-encoded to fit");
    }
    assert.match(result.stdout, /red square/u);
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("Read on an image the model cannot see explains instead of sending it", async () => {
  const model = await startFakeModel([
    { toolCall: { name: "Read", arguments: { file_path: "small.png" } } },
    { text: "Done." },
  ]);
  const home = await createIsolatedHome(model.port, {
    contextWindow: 200_000,
    inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
  });
  try {
    await writeFile(join(home.workspace, "small.png"), png(4, 3, [255, 0, 0]));
    const result = await runCli(["exec", "--cwd", home.workspace, "Describe the image"], { env: home.env, cwd: home.workspace });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(imageParts(model.turnRequests[1]!).length, 0, "no image part for a text-only model");
    const messages = (model.turnRequests[1]!.messages ?? []) as Array<{ role: string; content?: unknown }>;
    const toolResult = JSON.stringify(messages.filter((message) => message.role === "tool"));
    // Local vision assist (specs/provider-neutral-models.md): with no eligible local helper in this
    // isolated home, the model gets the explicit unread-image note instead of the image.
    assert.match(toolResult, /This image could not be read by a local vision helper\. Its contents are unknown\./u);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
