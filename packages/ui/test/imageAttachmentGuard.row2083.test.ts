// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/imageAttachmentGuard.row2083.test.ts
// specs/image-attachment-guard.md (row 2083): header reading and the pre-send checks.
import assert from "node:assert/strict";
import test from "node:test";
import { IMAGE_ATTACHMENT_MAX_BYTES, checkImageAttachment, readImageHeader } from "../src/lib/imageAttachmentGuard.js";

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}
function jpeg(width: number, height: number): Uint8Array {
  // SOI, an APP0 segment, then SOF0 with the size.
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
}
function gif(width: number, height: number): Uint8Array {
  return Uint8Array.from([...Array.from("GIF89a", (char) => char.charCodeAt(0)), width & 255, width >> 8, height & 255, height >> 8, 0, 0]);
}
function webpLossy(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set(Array.from("RIFF", (c) => c.charCodeAt(0)), 0);
  bytes.set(Array.from("WEBPVP8 ", (c) => c.charCodeAt(0)), 8);
  new DataView(bytes.buffer).setUint16(26, width, true);
  new DataView(bytes.buffer).setUint16(28, height, true);
  return bytes;
}

test("the header of each supported format gives its size", () => {
  assert.deepEqual(readImageHeader(png(1200, 800)), { format: "png", width: 1200, height: 800 });
  assert.deepEqual(readImageHeader(jpeg(640, 480)), { format: "jpeg", width: 640, height: 480 });
  assert.deepEqual(readImageHeader(gif(32, 16)), { format: "gif", width: 32, height: 16 });
  assert.deepEqual(readImageHeader(webpLossy(300, 200)), { format: "webp", width: 300, height: 200 });
  assert.equal(readImageHeader(Uint8Array.from([1, 2, 3, 4])), null);
  assert.equal(readImageHeader(new Uint8Array(0)), null);
});

test("an image within the limit with a readable header is accepted", () => {
  const result = checkImageAttachment({ name: "a.png", mimeType: "image/png", sizeBytes: 1000, head: png(10, 10) });
  assert.equal(result.ok, true);
});

test("an oversized image is refused with its size and the limit", () => {
  const result = checkImageAttachment({ name: "big.png", mimeType: "image/png", sizeBytes: IMAGE_ATTACHMENT_MAX_BYTES + 1, head: png(10, 10) });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? "" : result.reason, "too-large");
  assert.match(result.ok ? "" : result.message, /big\.png is 20 MB, more than the 20 MB limit/);
});

test("an unsupported type is refused naming the types models read; a supported type with a bad header is corrupt", () => {
  const tiff = checkImageAttachment({ name: "scan.tiff", mimeType: "image/tiff", sizeBytes: 100, head: Uint8Array.from([0x49, 0x49, 0x2a, 0]) });
  assert.equal(tiff.ok ? "" : tiff.reason, "unsupported");
  assert.match(tiff.ok ? "" : tiff.message, /PNG, JPEG, GIF or WebP/);
  const damaged = checkImageAttachment({ name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 100, head: Uint8Array.from([1, 2, 3, 4, 5]) });
  assert.equal(damaged.ok ? "" : damaged.reason, "corrupt");
  assert.match(damaged.ok ? "" : damaged.message, /photo\.jpg could not be read as an image/);
  const empty = checkImageAttachment({ name: "x.png", mimeType: "image/png", sizeBytes: 0, head: new Uint8Array(0) });
  assert.equal(empty.ok ? "" : empty.reason, "corrupt");
  const zero = checkImageAttachment({ name: "z.png", mimeType: "image/png", sizeBytes: 50, head: png(0, 10) });
  assert.equal(zero.ok ? "" : zero.reason, "corrupt");
});

test("a file with a supported header is accepted even when the browser reports no type", () => {
  assert.equal(checkImageAttachment({ name: "paste", mimeType: "", sizeBytes: 10, head: png(5, 5) }).ok, true);
});

test("real File objects: a good PNG passes, a damaged JPEG and a TIFF are refused, a text file is not an image", async () => {
  const { checkImageFile, isImageFile } = await import("../src/lib/imageAttachmentFiles.js");
  const good = new File([png(20, 10) as BlobPart], "good.png", { type: "image/png" });
  const damaged = new File([Uint8Array.from([0xff, 0xd8, 0x00, 0x01]) as BlobPart], "damaged.jpg", { type: "image/jpeg" });
  const tiff = new File([Uint8Array.from([0x49, 0x49, 0x2a, 0x00]) as BlobPart], "scan.tiff", { type: "image/tiff" });
  const text = new File(["hello"], "notes.txt", { type: "text/plain" });
  assert.equal((await checkImageFile(good)).ok, true);
  const damagedResult = await checkImageFile(damaged);
  assert.equal(damagedResult.ok ? "" : damagedResult.reason, "corrupt");
  const tiffResult = await checkImageFile(tiff);
  assert.equal(tiffResult.ok ? "" : tiffResult.reason, "unsupported");
  assert.equal(isImageFile(text), false);
  assert.equal((await checkImageFile(text)).ok, true, "only images are checked");
  assert.equal(isImageFile(new File([""], "photo.HEIC", { type: "" })), true, "an image extension counts without a type");
});

test("a user limit from Settings replaces the default and names the limit (row 2574)", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 10, 0, 0, 0, 10, 8, 6, 0, 0, 0]);
  const over = checkImageAttachment({ name: "photo.png", mimeType: "image/png", sizeBytes: 11 * 1024 * 1024, head: png, maxBytes: 10 * 1024 * 1024 });
  assert.equal(over.ok, false);
  assert.match(over.ok ? "" : over.message, /photo\.png is 11 MB, more than the 10 MB limit for images\. Change the limit in Settings\./);
  assert.equal(checkImageAttachment({ name: "photo.png", mimeType: "image/png", sizeBytes: 9 * 1024 * 1024, head: png, maxBytes: 10 * 1024 * 1024 }).ok, true);
});
