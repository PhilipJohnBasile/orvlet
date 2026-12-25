// ControlNet conditioning (specs/orvlet-engine-controlnet-row1282-v153.md): the service client sends
// the engine's `control` shape and reads what conditioned the image; the Host maps protocol params;
// the schemas keep control fields together, bounded and apart from edits; the catalog accepts the
// `image-control` kind; the panel helpers parse strength and condition.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  engineImageGenerateRequestSchema,
  orvletGenerateImageRequestParamsSchema,
  orvletGenerateImageResponseSchema,
} from "../packages/shared/src/engine-images.ts";
import { orvletEngineModelSchema } from "../packages/shared/src/orvlet-engine.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  agentImageRequestFromParams,
  createAgentImageGenerator,
} from "../packages/services/src/model-provider/agentImageGeneration.ts";
import { controlModelType, parseControlScale } from "../packages/ui/src/settings/model-library/imagesPanelShared.ts";

const TOKEN = "b".repeat(64);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0, 0, 0, 2, 0, 8, 2, 0, 0, 0] /* a 512×512 PNG header: the output check reads IHDR */);
const USED = { model: "orvlet/lllyasviel--control_v11p_sd15_canny", type: "canny", scale: 0.75 };

test("generateImage sends control and reads the ControlNet the engine used", async () => {
  const seen: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        created: 1, model: "orvlet/sd15", data: [{ seed: 5, b64_json: PNG.toString("base64") }], size: "512x512", steps: 20,
        output_format: "png", timings: { generation_seconds: 3, load_seconds: null }, control: USED,
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({ baseUrl: `http://127.0.0.1:${port}/v1`, token: TOKEN, generation: 1 }),
    });
    const control = { png: PNG.toString("base64"), type: "canny" as const, scale: 0.75 };
    const result = await media.generateImage({ prompt: "a garden", responseFormat: "b64_json", control });
    assert.deepEqual(seen[0]!.control, { image: PNG.toString("base64"), type: "canny", scale: 0.75 });
    assert.equal(seen[0]!.image, undefined);
    assert.deepEqual(result.control, USED);
    await assert.rejects(
      media.generateImage({ prompt: "x", responseFormat: "b64_json", control, sourcePng: PNG.toString("base64") }),
      /cannot be combined/u,
    );
    await assert.rejects(
      media.generateImage({ prompt: "x", responseFormat: "b64_json", control: { ...control, scale: 3 } }),
      /Invalid ControlNet/u,
    );
    assert.equal(seen.length, 1, "invalid conditions never reach the engine");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the Host maps protocol control params and returns what conditioned the image", async () => {
  const params = orvletGenerateImageRequestParamsSchema.parse({
    requestId: "r", sessionId: "s", workspace: { workspacePath: "/w", workspaceKey: "/w" }, prompt: "a garden",
    controlPng: PNG.toString("base64"), controlType: "depth", controlScale: 1.5,
  });
  const request = agentImageRequestFromParams(params, { workspacePath: "/w" } as never, new AbortController().signal);
  assert.deepEqual(request.control, { png: PNG.toString("base64"), type: "depth", scale: 1.5 });
  let forwarded: unknown;
  const media = {
    generateImage: async (input: unknown) => {
      forwarded = input;
      return { model: "orvlet/sd15", images: [{ seed: 3, png: new Uint8Array(PNG) }], width: 512, height: 512, steps: 20, seconds: 2, control: { ...USED, type: "depth" as const, scale: 1.5 } };
    },
  };
  const made = await createAgentImageGenerator(media, async () => "orvlet/sd15")(request);
  assert.ok(orvletGenerateImageResponseSchema.safeParse(made).success, JSON.stringify(made));
  assert.equal(made.ok && made.control?.type, "depth");
  assert.deepEqual((forwarded as { control?: unknown }).control, request.control);
});

test("schemas keep control fields together, bounded, and apart from edits", () => {
  const base = { requestId: "r", sessionId: "s", workspace: { workspacePath: "/w", workspaceKey: "/w" }, prompt: "x" };
  for (const invalid of [
    { ...base, controlPng: "AAAA" },
    { ...base, controlType: "canny" },
    { ...base, controlModel: "m" },
    // OpenPose became a supported condition in row 1572 (specs/orvlet-engine-controlnet-row1282-v153.md);
    // a condition the engine does not know is still refused.
    { ...base, controlPng: "AAAA", controlType: "segmentation" },
    { ...base, controlPng: "AAAA", controlType: "canny", controlScale: -1 },
    { ...base, controlPng: "AAAA", controlType: "canny", sourcePng: "AAAA" },
  ]) {
    assert.equal(orvletGenerateImageRequestParamsSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  for (const type of ["canny", "lineart", "depth", "pose"]) {
    assert.ok(orvletGenerateImageRequestParamsSchema.safeParse({ ...base, controlPng: "AAAA", controlType: type }).success, type);
  }
  const id = "123e4567-e89b-42d3-a456-426614174000";
  assert.ok(engineImageGenerateRequestSchema.safeParse({ requestId: id, prompt: "x", control: { imageId: id, type: "lineart" } }).success);
  // The panel never sends a path or bytes: only Main's id for a picked file.
  assert.equal(engineImageGenerateRequestSchema.safeParse({ requestId: id, prompt: "x", control: { imageId: id, type: "canny", path: "/etc/passwd" } }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ requestId: id, prompt: "x", control: { imageId: "not-a-uuid", type: "canny" } }).success, false);
  const entry = { id: "orvlet/c", name: "c", source: "orvlet", format: "diffusers", path: "/m/c", sizeBytes: 1, kind: "image-control", readiness: "canny ControlNet", capabilities: ["image-control", "image-control-canny"] };
  assert.ok(orvletEngineModelSchema.safeParse(entry).success);
  assert.equal(controlModelType(entry.capabilities), "canny");
  assert.deepEqual(parseControlScale(""), { ok: true });
  assert.deepEqual(parseControlScale("0"), { ok: true, value: 0 });
  assert.equal(parseControlScale("2.5").ok, false);
});
