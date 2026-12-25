// Image generation with the Orvlet Engine (specs/orvlet-engine-images.md): the service client
// against a loopback fake engine (JSON and streamed answers, progress, validation, errors), the
// GenerateImage Host generator, the protocol schemas, Main's images-folder confinement, the engine
// options, and the Images panel's pure helpers.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  engineImageGenerateRequestSchema,
  engineImageSizeSchema,
  imageGenerationRuntimePreferenceSchema,
  isPngBytes,
  orvletGenerateImageRequestParamsSchema,
  orvletGenerateImageResponseSchema,
} from "../packages/shared/src/engine-images.ts";
import { orvletEngineModelSchema, orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { createAgentImageGenerator } from "../packages/services/src/model-provider/agentImageGeneration.ts";
import { buildOrvletEngineOptions } from "../packages/desktop/src/main/orvletEngine.ts";
import {
  checkedEngineImage,
  listEngineImageEntries,
  resolveEngineImagePath,
} from "../packages/desktop/src/main/orvletEngineImageFiles.ts";
import {
  imageProgressLabel,
  imageProgressPercent,
  parseGuidance,
  parseLoRAScale,
  parseSeed,
  parseSteps,
} from "../packages/ui/src/settings/model-library/imagesPanelShared.ts";
import { readGenerateImageView } from "../packages/ui/src/ToolCallBlocks/renderers/generateImageView.ts";

const TOKEN = "a".repeat(64);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0, 0, 0, 2, 0, 8, 2, 0, 0, 0] /* a 512×512 PNG header: the output check reads IHDR */);

async function withEngine(
  handler: (body: Record<string, unknown>, respond: (status: number, type: string, text: string) => void) => void,
  body: (endpoint: () => Promise<{ baseUrl: string; token: string; generation: number }>, seen: Record<string, unknown>[]) => Promise<void>,
) {
  const seen: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      seen.push({ path: request.url, ...parsed });
      handler(parsed, (status, type, text) => {
        response.writeHead(status, { "Content-Type": type });
        response.end(text);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await body(async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }), seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const answer = (format: "b64_json" | "url") =>
  JSON.stringify({
    created: 1,
    model: "acme/tiny",
    data: [format === "url" ? { seed: 5, path: "/data/engine/images/image-20260926-120000-0123abcd.png", url: "file:///x" } : { seed: 5, b64_json: PNG.toString("base64") }],
    size: "512x512",
    steps: 4,
    output_format: "png",
    timings: { generation_seconds: 1.25, load_seconds: 0.5 },
  });

test("generateImage sends the OpenAI shape and reads a PNG", async () => {
  await withEngine(
    (_body, respond) => respond(200, "application/json", answer("b64_json")),
    async (endpoint, seen) => {
      const media = createOrvletEngineMediaService({ endpoint });
      const result = await media.generateImage({ prompt: " a fox ", size: "512x512", steps: 4, seed: 5, responseFormat: "b64_json" });
      assert.equal(result.model, "acme/tiny");
      assert.equal(result.width, 512);
      assert.equal(result.loadSeconds, 0.5);
      assert.deepEqual(Buffer.from(result.images[0]!.png!), PNG);
      assert.deepEqual(seen[0], { path: "/v1/images/generations", prompt: "a fox", response_format: "b64_json", size: "512x512", steps: 4, seed: 5 });
    },
  );
});

test("generateImage streams progress and returns the completed answer", async () => {
  const frames = [
    `event: image_generation.loading\ndata: {"type":"image_generation.loading","model":"acme/tiny"}\n\n`,
    `event: image_generation.progress\ndata: {"phase":"encoding","step":0,"steps":2,"image_index":1,"images":1}\n\n`,
    `event: image_generation.progress\ndata: {"phase":"denoising","step":1,"steps":2,"image_index":1,"images":1}\n\n`,
    `event: image_generation.progress\ndata: {"phase":"denoising","step":2,"steps":2,"image_index":1,"images":1}\n\n`,
    `event: image_generation.completed\ndata: ${answer("url")}\n\n`,
  ].join("");
  await withEngine(
    (_body, respond) => respond(200, "text/event-stream", frames),
    async (endpoint, seen) => {
      const media = createOrvletEngineMediaService({ endpoint });
      const progress: string[] = [];
      const result = await media.generateImage({
        prompt: "a fox",
        responseFormat: "url",
        onProgress: (event) => progress.push(`${event.phase}:${event.step}`),
      });
      assert.deepEqual(progress, ["loading:0", "encoding:0", "denoising:1", "denoising:2"]);
      assert.equal(result.images[0]!.path, "/data/engine/images/image-20260926-120000-0123abcd.png");
      assert.equal(seen[0]!.stream, true);
    },
  );
});

test("generateImage reports the engine's refusal and a streamed error", async () => {
  await withEngine(
    (_body, respond) => respond(503, "application/json", JSON.stringify({ error: { message: "Unload the chat model." } })),
    async (endpoint) => {
      const media = createOrvletEngineMediaService({ endpoint });
      await assert.rejects(media.generateImage({ prompt: "x", responseFormat: "b64_json" }), /Unload the chat model/u);
    },
  );
  await withEngine(
    (_body, respond) =>
      respond(200, "text/event-stream", `event: error\ndata: {"type":"error","error":{"message":"Out of memory","status":503}}\n\n`),
    async (endpoint) => {
      const media = createOrvletEngineMediaService({ endpoint });
      await assert.rejects(media.generateImage({ prompt: "x", responseFormat: "url", onProgress: () => {} }), /Out of memory/u);
    },
  );
  await withEngine(
    (_body, respond) => respond(200, "application/json", answer("b64_json").replace(PNG.toString("base64"), Buffer.from("not a png").toString("base64"))),
    async (endpoint) => {
      const media = createOrvletEngineMediaService({ endpoint });
      await assert.rejects(media.generateImage({ prompt: "x", responseFormat: "b64_json" }), /not a PNG/u);
    },
  );
  const without = createOrvletEngineMediaService({});
  await assert.rejects(without.generateImage({ prompt: "x", responseFormat: "b64_json" }), /desktop app/u);
});

test("the GenerateImage Host generator needs a chosen model and returns base64 PNG", async () => {
  const request = { workspace: { workspacePath: "/w" } as never, prompt: "a fox", signal: new AbortController().signal };
  const media = {
    generateImage: async () => ({ model: "acme/tiny", images: [{ seed: 3, png: new Uint8Array(PNG) }], width: 256, height: 256, steps: 4, seconds: 2 }),
  };
  const none = await createAgentImageGenerator(media, async () => undefined)(request);
  assert.equal(none.ok, false);
  const made = await createAgentImageGenerator(media, async () => "acme/tiny")(request);
  assert.ok(orvletGenerateImageResponseSchema.safeParse(made).success);
  assert.equal(made.ok && Buffer.from(made.png, "base64").equals(PNG), true);
});

test("schemas bound sizes, ids and preferences", () => {
  assert.ok(engineImageSizeSchema.safeParse("512x768").success);
  for (const bad of ["128x512", "512x4096", "516x512", "512", "abcxdef"]) assert.ok(!engineImageSizeSchema.safeParse(bad).success, bad);
  assert.ok(engineImageGenerateRequestSchema.safeParse({ requestId: crypto.randomUUID(), prompt: "x", steps: 4 }).success);
  assert.ok(!engineImageGenerateRequestSchema.safeParse({ requestId: crypto.randomUUID(), prompt: "x", path: "/etc" }).success);
  assert.ok(
    orvletGenerateImageRequestParamsSchema.safeParse({ requestId: "r", sessionId: "s", workspace: { workspacePath: "/w", workspaceKey: "/w" }, prompt: "x" }).success,
  );
  assert.ok(imageGenerationRuntimePreferenceSchema.safeParse({ enabled: true, model: "acme/tiny" }).success);
  assert.ok(isPngBytes(new Uint8Array(PNG)) && !isPngBytes(new Uint8Array([1, 2, 3])));
  assert.ok(orvletEngineModelSchema.safeParse({
    id: "acme/tiny", name: "acme/tiny", source: "huggingface", format: "diffusers", path: "/p", sizeBytes: 1,
    kind: "image", readiness: "FLUX.1 text-to-image pipeline (safetensors).",
  }).success);
});

test("Main passes the chosen image model to the engine", () => {
  const options = buildOrvletEngineOptions({ orvletImageModel: " acme/tiny " }, "/data", "/home/u");
  assert.equal(options.imageModel, "acme/tiny");
  assert.ok(orvletEngineOptionsSchema.safeParse(options).success);
  assert.equal(buildOrvletEngineOptions({ orvletImageModel: "" }, "/data", "/home/u").imageModel, undefined);
});

test("Main reads only engine image names inside the images folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-engine-images-"));
  try {
    const images = join(root, "images");
    await mkdir(images);
    const good = "image-20260926-120000-0123abcd.png";
    await writeFile(join(images, good), PNG);
    await writeFile(join(images, "notes.txt"), "x");
    await writeFile(join(root, "secret.png"), PNG);
    await symlink(join(root, "secret.png"), join(images, "image-20260926-120001-0123abce.png"));
    assert.equal(resolveEngineImagePath(images, good), join(images, good));
    for (const bad of ["../secret.png", "/etc/passwd", "notes.txt", "image-2026.png", 42]) {
      assert.equal(resolveEngineImagePath(images, bad), undefined, String(bad));
    }
    assert.equal(await checkedEngineImage(images, good), join(images, good));
    await assert.rejects(checkedEngineImage(images, "image-20260926-120001-0123abce.png"), /plain file/u, "a link is refused");
    await assert.rejects(checkedEngineImage(images, "../secret.png"), /not an image/u);
    const listed = await listEngineImageEntries(images, new Map([[good, { seed: 9 }]]));
    assert.deepEqual(listed.map((entry) => [entry.id, entry.seed]), [[good, 9]]);
    assert.deepEqual(await listEngineImageEntries(join(root, "missing"), new Map()), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the transcript card reads the tool's result text", () => {
  const view = readGenerateImageView(
    {
      status: "completed",
      output: "Saved a 512×512 PNG to images/lighthouse.png (model segmind/tiny-sd, seed 139855178, 20 steps, 1.9 s). The user sees it in the transcript.",
      raw: {},
    } as never,
    "/work/",
  );
  assert.deepEqual(view, {
    status: "success", filePath: "images/lighthouse.png", absolutePath: "/work/images/lighthouse.png",
    width: 512, height: 512, model: "segmind/tiny-sd", seed: 139855178, steps: 20, seconds: 1.9,
  });
  const failed = readGenerateImageView({ status: "completed", output: "GenerateImage failed: a.png already exists.", raw: {} } as never);
  assert.deepEqual(failed, { status: "failed", error: "a.png already exists." });
  assert.equal(readGenerateImageView({ status: "completed", output: "something else", raw: {} } as never), null);
});

test("Images panel helpers", () => {
  assert.deepEqual(parseSteps(""), { ok: true });
  assert.deepEqual(parseSteps("4"), { ok: true, value: 4 });
  assert.equal(parseSteps("0").ok, false);
  assert.equal(parseSteps("2.5").ok, false);
  assert.deepEqual(parseSeed("42"), { ok: true, value: 42 });
  assert.equal(parseSeed("-1").ok, false);
  assert.equal(parseSeed("4294967296").ok, false);
  const base = { requestId: crypto.randomUUID(), image: 1, images: 1 };
  assert.equal(imageProgressLabel({ ...base, phase: "denoising", step: 2, steps: 4 }), "Step 2 of 4");
  assert.match(imageProgressLabel({ ...base, phase: "loading", step: 0, steps: 0, model: "acme/tiny" }), /Loading acme\/tiny/u);
  assert.equal(imageProgressPercent({ ...base, phase: "denoising", step: 4, steps: 4 }), 95);
  assert.equal(imageProgressPercent({ ...base, phase: "decoding", step: 4, steps: 4, image: 2, images: 2 }), 98);
});


test("Images control parsing keeps zero/negative scales and defaults, refusing invalid drafts", () => {
  assert.deepEqual(parseGuidance(""), { ok: true });
  assert.deepEqual(parseGuidance("0"), { ok: true, value: 0 });
  assert.deepEqual(parseGuidance("30"), { ok: true, value: 30 });
  assert.deepEqual(parseLoRAScale("-0.25"), { ok: true, value: -0.25 });
  assert.deepEqual(parseLoRAScale("0"), { ok: true, value: 0 });
  for (const invalid of ["NaN", "Infinity", "31", "-1"]) assert.equal(parseGuidance(invalid).ok, false);
  for (const invalid of ["", "NaN", "Infinity", "4.1", "-4.1"]) assert.equal(parseLoRAScale(invalid).ok, false);
});

test("Main passes the background response retention only when set and valid", () => {
  const build = (value: unknown) => buildOrvletEngineOptions({ orvletEngineBackgroundResponseTTLSeconds: value as number }, "/data", "/home/u");
  assert.equal(build(undefined).backgroundResponseTTLSeconds, undefined);
  assert.equal(build(3_600).backgroundResponseTTLSeconds, 3_600);
  assert.equal(build(59).backgroundResponseTTLSeconds, undefined);
  assert.equal(build(604_801).backgroundResponseTTLSeconds, undefined);
  assert.equal(build(90.5).backgroundResponseTTLSeconds, undefined);
  assert.ok(orvletEngineOptionsSchema.safeParse(build(60)).success);
});
