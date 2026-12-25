// Row 1501, v295 image case (specs/orvlet-engine-images.md, "Options of the chosen model", "Output
// check", "Failures"): the catalog's options parse, the batch count travels as `n`, every answer is
// checked against what was asked (count and each PNG's real dimensions), and failures are told
// apart without ever calling a local refusal an account limit or a retirement, with one request and
// no retry or switch to another endpoint.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  classifyEngineImageFailure,
  describeEngineImageFailure,
  engineImageCountChoices,
  engineImageGenerateRequestSchema,
  engineImageOutputProblem,
  engineImageSizeProblem,
  expectedEngineImageSize,
  pngDimensions,
  readEngineImageOptions,
  type EngineImageOptions,
} from "../packages/shared/src/engine-images.ts";
import { orvletEngineModelSchema } from "../packages/shared/src/orvlet-engine.ts";
import { createOrvletEngineMediaService, OrvletEngineMediaError } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { pngFileDimensions, savedEngineImagesProblem } from "../packages/desktop/src/main/orvletEngineImageFiles.ts";

const TOKEN = "c".repeat(64);

/** The first 33 bytes of a PNG of this size (signature and IHDR), which is all the check reads. */
function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8;
  header[25] = 2;
  return header;
}

const KLEIN: EngineImageOptions = {
  family: "flux2-klein", familyName: "FLUX.2 Klein", nativeWidth: 1024, nativeHeight: 1024, sizeMultiple: 16,
  minSide: 256, maxSide: 2048, maxPixels: 2048 * 2048, maxImages: 4, defaultSteps: 4, maxSteps: 50,
  guidance: false, negativePrompt: false, editing: false, editingReason: "text only", control: false,
};

async function withEngine(
  reply: (body: Record<string, unknown>) => { status: number; json: unknown },
  run: (media: ReturnType<typeof createOrvletEngineMediaService>, seen: Record<string, unknown>[]) => Promise<void>,
) {
  const seen: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      seen.push({ path: request.url, ...body });
      const { status, json } = reply(body);
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }) }), seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const answer = (size: string, pngs: Buffer[]) => ({
  status: 200,
  json: {
    created: 1, model: "orvlet/klein", size, steps: 4, output_format: "png",
    data: pngs.map((png, index) => ({ seed: 10 + index, b64_json: png.toString("base64") })),
    timings: { generation_seconds: 1, load_seconds: null },
  },
});

test("catalog options parse and drive sizes and counts", () => {
  const entry = orvletEngineModelSchema.parse({
    id: "orvlet/klein", name: "klein", source: "orvlet", format: "diffusers", path: "/m", sizeBytes: 1, kind: "image",
    readiness: "FLUX.2 Klein text-to-image pipeline (safetensors).", capabilities: ["image"], imageOptions: KLEIN,
  });
  assert.deepEqual(readEngineImageOptions(entry), KLEIN);
  assert.equal(readEngineImageOptions({ imageOptions: { family: "x" } }), undefined, "partial options are not trusted");
  assert.equal(readEngineImageOptions(undefined), undefined);
  assert.equal(engineImageSizeProblem("1024x768", KLEIN), undefined);
  assert.match(engineImageSizeProblem("1000x768", KLEIN)!, /multiple of 16/u);
  assert.match(engineImageSizeProblem("4096x256", KLEIN)!, /256 to 2048/u);
  assert.deepEqual(engineImageCountChoices(KLEIN), [1, 2, 3, 4]);
  assert.deepEqual(engineImageCountChoices({ ...KLEIN, maxImages: 1 }), [1]);
  assert.deepEqual(engineImageCountChoices(undefined), [1]);
  assert.ok(engineImageGenerateRequestSchema.safeParse({ requestId: "123e4567-e89b-42d3-a456-426614174000", prompt: "x", count: 4 }).success);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ requestId: "123e4567-e89b-42d3-a456-426614174000", prompt: "x", count: 5 }).success, false);
});

test("PNG dimensions and the expected size", () => {
  assert.deepEqual(pngDimensions(pngHeader(768, 512)), { width: 768, height: 512 });
  assert.equal(pngDimensions(Buffer.from("not a png at all, really not")), undefined);
  assert.deepEqual(expectedEngineImageSize({ size: "1024x768" }), { width: 1024, height: 768 });
  assert.deepEqual(expectedEngineImageSize({ source: { width: 640, height: 512 } }), { width: 640, height: 512 });
  assert.deepEqual(expectedEngineImageSize({ options: KLEIN }), { width: 1024, height: 1024 });
  assert.equal(expectedEngineImageSize({}), undefined);
  assert.equal(
    engineImageOutputProblem({ requestedCount: 2, expected: undefined, reported: { width: 512, height: 512 }, actual: [{ width: 512, height: 512 }] }),
    "The Orvlet Engine returned 1 of the 2 images asked for.",
  );
});

test("the batch count is sent as n and every returned PNG is checked against the request", async () => {
  await withEngine(
    () => answer("1024x768", [pngHeader(1024, 768), pngHeader(1024, 768)]),
    async (media, seen) => {
      const result = await media.generateImage({ prompt: "a sign", size: "1024x768", count: 2, responseFormat: "b64_json" });
      assert.equal(result.images.length, 2);
      assert.equal(seen[0]!.n, 2);
    },
  );
  // A PNG whose real size differs from the requested (and reported) size is refused.
  await withEngine(
    () => answer("1024x768", [pngHeader(1024, 768), pngHeader(768, 768)]),
    async (media) => {
      await assert.rejects(media.generateImage({ prompt: "a sign", size: "1024x768", count: 2, responseFormat: "b64_json" }), (error) => {
        assert.ok(error instanceof OrvletEngineMediaError);
        assert.equal(error.code, "output_mismatch");
        assert.match(error.message, /Image 2 is 768×768, not the 1024×768 asked for\./u);
        assert.equal(classifyEngineImageFailure(error), "output-mismatch");
        return true;
      });
    },
  );
  // A reported size that is not the requested one is refused even when the PNG agrees with it.
  await withEngine(
    () => answer("512x512", [pngHeader(512, 512)]),
    async (media) => {
      await assert.rejects(media.generateImage({ prompt: "x", size: "1024x768", responseFormat: "b64_json" }), /reported 512×512, not the 1024×768/u);
    },
  );
  // Fewer images than asked for.
  await withEngine(
    () => answer("512x512", [pngHeader(512, 512)]),
    async (media) => {
      await assert.rejects(media.generateImage({ prompt: "x", count: 3, responseFormat: "b64_json" }), /1 of the 3 images/u);
    },
  );
  // An edit without a size keeps the source's dimensions.
  await withEngine(
    () => answer("512x512", [pngHeader(512, 512)]),
    async (media) => {
      await assert.rejects(
        media.generateImage({ prompt: "x", sourcePng: pngHeader(640, 512).toString("base64"), responseFormat: "b64_json" }),
        /not the 640×512 asked for/u,
      );
    },
  );
});

test("failures are told apart from status and code, once, with no retry or switch", async () => {
  const cases: Array<[number, Record<string, unknown>, string, RegExp]> = [
    [400, { message: "FLUX.2 Klein does not support image-to-image or masked edits.", code: "unavailable_capability" }, "unsupported", /^Not supported by this image model: FLUX\.2 Klein/u],
    [400, { message: "No image model is chosen. Choose one in Orvlet: Settings → Model library → Use for images.", code: "unavailable_capability" }, "not-chosen", /^No image model chosen:/u],
    [400, { message: "Each side of size must be from 256 to 2048 pixels.", code: "invalid_input" }, "invalid", /^Invalid request:/u],
    [404, { message: "The image model 'orvlet/gone' is not on this Mac.", code: "model_not_found" }, "not-on-this-mac", /^Image model not on this Mac:/u],
    [403, { message: "Browser-origin requests are not supported by the local API." }, "engine-access", /^Orvlet Engine access check:/u],
    [401, { message: "A valid local API key is required." }, "engine-access", /^Orvlet Engine access check:/u],
    [503, { message: "Unload the chat model first.", code: "resource_pressure" }, "busy", /^Orvlet Engine busy or short of memory:/u],
  ];
  for (const [status, error, kind, label] of cases) {
    await withEngine(
      () => ({ status, json: { error } }),
      async (media, seen) => {
        await assert.rejects(media.generateImage({ prompt: "x", responseFormat: "b64_json" }), (thrown) => {
          assert.ok(thrown instanceof OrvletEngineMediaError);
          assert.equal(classifyEngineImageFailure(thrown), kind, `${status} ${String(error.message)}`);
          assert.match(describeEngineImageFailure(thrown), label);
          // A local refusal is never an account limit, an entitlement or a retirement.
          assert.doesNotMatch(describeEngineImageFailure(thrown), /account|entitle|retired|plan\b|ChatGPT/iu);
          return true;
        });
        assert.equal(seen.length, 1, "one request: no retry and no other endpoint");
      },
    );
  }
});

test("Main checks each saved file's own PNG size and the count before reporting success", async () => {
  const folder = await mkdtemp(join(tmpdir(), "orvlet-image-check-"));
  try {
    const good = join(folder, "image-20261011-120000-0123abcd.png");
    const wrong = join(folder, "image-20261011-120001-0123abce.png");
    await writeFile(good, pngHeader(1024, 768));
    await writeFile(wrong, pngHeader(768, 1024));
    const truncated = join(folder, "image-20261011-120002-0123abcf.png");
    await writeFile(truncated, pngHeader(1024, 768).subarray(0, 20));
    const dims = await Promise.all([good, wrong, truncated].map((path) => pngFileDimensions(path)));
    assert.deepEqual(dims, [{ width: 1024, height: 768 }, { width: 768, height: 1024 }, undefined]);
    const result = { width: 1024, height: 768 };
    assert.equal(savedEngineImagesProblem({ size: "1024x768", count: 1 }, result, [dims[0]]), undefined);
    assert.equal(savedEngineImagesProblem({ size: "1024x768", count: 2 }, result, [dims[0], dims[0]]), undefined);
    assert.equal(
      savedEngineImagesProblem({ size: "1024x768", count: 2 }, result, [dims[0], dims[1]]),
      "Output does not match the request: Image 2 is 768×1024, not the 1024×768 asked for. The files stay in the gallery.",
    );
    assert.match(savedEngineImagesProblem({ size: "1024x768", count: 2 }, result, [dims[0]])!, /1 of the 2 images/u);
    assert.match(savedEngineImagesProblem({ size: "1024x768" }, result, [dims[2]])!, /Image 1 is not a readable PNG/u);
    // An edit without a size must keep the source's size.
    assert.match(
      savedEngineImagesProblem({ sourcePng: pngHeader(640, 512).toString("base64") }, result, [dims[0]])!,
      /reported 1024×768, not the 640×512 asked for/u,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
