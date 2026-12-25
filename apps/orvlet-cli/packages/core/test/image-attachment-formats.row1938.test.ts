// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/image-attachment-formats.row1938.test.ts
// Row 1938 (specs/image-attachment-formats.md): GIF and WebP attach as images beside PNG and JPEG; other
// image formats get one clear error that names the format and the four that work.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { imageAttachmentFormatProblem, unsupportedImageFormatLabel } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { resolveTurnAttachments } from "../src/runtime/helpers/attachments.ts";

test("the four supported formats have no problem and the others name their format", () => {
  for (const [filename, mimeType] of [["a.png", "image/png"], ["b.jpg", "image/jpeg"], ["c.GIF", "image/gif"], ["d.webp", "image/webp"], ["e.jpeg", "image/jpg"]]) {
    assert.equal(imageAttachmentFormatProblem({ filename: filename!, mimeType }), undefined, filename);
  }
  assert.equal(unsupportedImageFormatLabel({ filename: "logo.svg", mimeType: "image/svg+xml" }), "SVG");
  assert.equal(unsupportedImageFormatLabel({ filename: "scan.TIFF" }), "TIFF");
  assert.equal(unsupportedImageFormatLabel({ filename: "photo.heic", mimeType: "image/heic" }), "HEIC");
  assert.equal(unsupportedImageFormatLabel({ filename: "x.bmp", mimeType: "" }), "BMP");
  assert.equal(unsupportedImageFormatLabel({ filename: "notes.txt", mimeType: "text/plain" }), undefined);
  const message = imageAttachmentFormatProblem({ filename: "logo.svg", mimeType: "image/svg+xml" });
  assert.match(message ?? "", /logo\.svg is a SVG image.*PNG, JPEG, GIF and WebP/u);
});

test("GIF and WebP files become image blocks; an unsupported image is refused in words", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-image-formats-"));
  try {
    await writeFile(join(dir, "anim.gif"), Buffer.from("GIF89a\u0001\u0000\u0001\u0000"));
    await writeFile(join(dir, "pic.webp"), Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "));
    await writeFile(join(dir, "logo.svg"), Buffer.from("<svg/>"));
    await writeFile(join(dir, "scan.bmp"), Buffer.from("BM"));
    const resolved = await resolveTurnAttachments(
      [
        { type: "image", path: join(dir, "anim.gif") },
        { type: "image", path: join(dir, "pic.webp") },
        { type: "image", path: join(dir, "logo.svg"), mimeType: "image/svg+xml" },
        { type: "image", path: join(dir, "scan.bmp") },
        { type: "image", content: `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`, filename: "inline.svg" },
      ],
      { fileSystemPort: new NodeFileSystemAdapter(), traceContext: {} as never, workingDirectory: dir },
    );
    const [gif, webp, svg, bmp, inline] = resolved.map((entry) => entry.contentBlock);
    assert.equal(gif?.type === "image" && gif.mediaType, "image/gif");
    assert.equal(webp?.type === "image" && webp.mediaType, "image/webp");
    for (const [block, label] of [[svg, "SVG"], [bmp, "BMP"], [inline, "SVG"]] as const) {
      assert.equal(block?.type, "text");
      assert.match(block?.type === "text" ? block.text : "", new RegExp(`is a ${label} image.*PNG, JPEG, GIF and WebP`, "u"));
    }
    assert.equal(resolved[2]?.metadata.errorCode, "attachment_image_format_unsupported");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
