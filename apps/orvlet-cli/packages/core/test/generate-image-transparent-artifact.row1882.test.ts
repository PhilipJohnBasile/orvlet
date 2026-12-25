// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/generate-image-transparent-artifact.row1882.test.ts
// Row 1882 (specs/orvlet-engine-images.md, "Transparent backgrounds and conversation images"): the tool can
// ask for a transparent background and can edit a PNG that is already in the conversation, named by its
// artifact address, or on disk.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GenerateImageInputSchema, type ImageGenerationPort } from "@orvlet/contracts";
import { BackgroundNotUniformError, removeUniformBackground } from "../../adapters/src/image/background-removal.ts";
import { decodeBitmap, encodePngRgba } from "../../adapters/src/image/bitmap-codec.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

async function subjectOnWhite(size = 40): Promise<Uint8Array> {
  const data = new Uint8Array(size * size * 4).fill(255);
  // A red disc with a white hole inside it: the hole is enclosed, so it must stay opaque.
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - size / 2;
      const dy = y - size / 2;
      const r = Math.hypot(dx, dy);
      if (r < 14 && r > 4) {
        const i = (y * size + x) * 4;
        data[i] = 255;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 255;
      }
    }
  }
  return new Uint8Array(encodePngRgba(size, size, data));
}

test("a plain background becomes transparent, the subject and its enclosed area stay opaque", async () => {
  const out = await decodeBitmap(await removeUniformBackground(await subjectOnWhite()));
  const alpha = (x: number, y: number) => out.data[(y * out.width + x) * 4 + 3]!;
  assert.equal(alpha(0, 0), 0);
  assert.equal(alpha(39, 39), 0);
  assert.equal(alpha(20, 20), 255, "the white centre is enclosed by the subject and stays opaque");
  assert.equal(alpha(20 + 10, 20), 255, "the subject stays opaque");
});

test("a busy background is refused with advice instead of a bad cut-out", async () => {
  const data = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      const i = (y * 32 + x) * 4;
      const alt = (x * 37 + y * 91) % 2 !== 0;
      data[i] = alt ? 0x10 : 0xe0;
      data[i + 1] = alt ? 0x20 : 0xc0;
      data[i + 2] = alt ? 0x30 : 0x70;
      data[i + 3] = 255;
    }
  }
  await assert.rejects(removeUniformBackground(new Uint8Array(encodePngRgba(32, 32, data))), BackgroundNotUniformError);
});

test("the tool schema takes background and source_artifact with the same edit rules as source_path", () => {
  const ok = GenerateImageInputSchema.safeParse({ prompt: "a cat", path: "cat.png", background: "transparent" });
  assert.equal(ok.success, true);
  const edit = GenerateImageInputSchema.safeParse({ prompt: "x", path: "b.png", source_artifact: "orvlet-artifact://s/1", strength: 0.5 });
  assert.equal(edit.success, true);
  assert.equal(GenerateImageInputSchema.safeParse({ prompt: "x", path: "b.png", source_artifact: "https://x/y.png" }).success, false);
  assert.equal(GenerateImageInputSchema.safeParse({ prompt: "x", path: "b.png", source_path: "a.png", source_artifact: "orvlet-artifact://s/1" }).success, false);
  assert.equal(GenerateImageInputSchema.safeParse({ prompt: "x", path: "b.png", strength: 0.5 }).success, false);
});

test("the handler passes the transparent request and a conversation image to the port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-gen-transparent-"));
  try {
    const sent: Array<Record<string, unknown>> = [];
    const png = await subjectOnWhite(16);
    const port: ImageGenerationPort = {
      generate: async (input) => {
        sent.push(input as unknown as Record<string, unknown>);
        return { png, width: 16, height: 16, seed: 1, steps: 4, model: "sd", seconds: 0.1 };
      },
    };
    const conversationPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const context = {
      sessionId: "s1",
      workspaceRoot: dir,
      workingDirectory: dir,
      abortSignal: new AbortController().signal,
      imageGenerationPort: port,
      fileSystemPort: new NodeFileSystemAdapter(),
      artifactStore: { readToolResultBinaryArtifact: async (request: { uri: string }) => ({ uri: request.uri, bytes: conversationPng, contentType: "image/png" }) },
    } as unknown as ToolExecutionContext;
    const result = (await generateImageToolEntry.handler(
      { prompt: "a cat", path: "cat.png", background: "transparent", source_artifact: "orvlet-artifact://s/1" },
      context,
    )) as { status: string; background?: string };
    assert.equal(result.status, "success");
    assert.equal(result.background, "transparent");
    assert.equal(sent[0]!.background, "transparent");
    assert.match(String(sent[0]!.prompt), /plain, solid white background/u);
    assert.deepEqual([...(sent[0]!.sourcePng as Uint8Array)], [...conversationPng]);
    assert.ok((await readFile(join(dir, "cat.png"))).length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
