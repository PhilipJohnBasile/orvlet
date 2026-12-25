// Diffusion LoRA selection stays in the explicit Images panel flow and is validated before the
// local Engine receives the request. It is not exposed through the agent GenerateImage tool.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  engineImageGenerateRequestSchema,
  orvletGenerateImageRequestParamsSchema,
} from "../packages/shared/src/engine-images.ts";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";

const TOKEN = "b".repeat(64);
const RESPONSE = JSON.stringify({
  model: "local/flux-dev",
  data: [{ seed: 7, b64_json: "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOt" /* a 512×512 PNG header */ }],
  size: "512x512",
  steps: 28,
  timings: { generation_seconds: 1, load_seconds: 0 },
});

async function withEngine(body: (seen: Record<string, unknown>) => Promise<void>) {
  let seen: Record<string, unknown> | undefined;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      seen = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(RESPONSE);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const media = createOrvletEngineMediaService({
      endpoint: async () => ({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        token: TOKEN,
        generation: 1,
      }),
    });
    const request = {
      prompt: "a blue glass flower",
      responseFormat: "b64_json" as const,
      seed: 7,
      steps: 28,
      guidanceScale: 3.5,
      loras: [
        { path: "/Users/test/Adapters/style.safetensors", scale: 0.75 },
        { path: "/Users/test/Adapters/light.safetensors", scale: -0.25 },
      ],
    };
    await media.generateImage(request);
    await body(seen ?? {});
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("the Images request accepts bounded diffusion controls and local LoRA selections", () => {
  const requestId = crypto.randomUUID();
  const valid = {
    requestId,
    prompt: "a blue glass flower",
    seed: 4_294_967_295,
    steps: 28,
    guidanceScale: 3.5,
    loras: [
      { path: "/Users/test/Adapters/style.safetensors", scale: 0.75 },
      { path: "/Users/test/Adapters/light.safetensors", scale: -0.25 },
    ],
  };
  assert.ok(engineImageGenerateRequestSchema.safeParse(valid).success);
  assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...valid, guidanceScale: 31 }).success);
  assert.ok(
    !engineImageGenerateRequestSchema.safeParse({
      ...valid,
      loras: [{ path: "relative.safetensors", scale: 1 }],
    }).success,
  );
  assert.ok(
    !engineImageGenerateRequestSchema.safeParse({
      ...valid,
      loras: [{ path: "/tmp/a.safetensors", scale: 4.01 }],
    }).success,
  );
  assert.ok(
    !engineImageGenerateRequestSchema.safeParse({
      ...valid,
      loras: Array.from({ length: 5 }, (_item, index) => ({
        path: `/tmp/${index}.safetensors`,
        scale: 1,
      })),
    }).success,
  );

  // Agent-generated image requests cannot smuggle a renderer-selected local adapter path.
  assert.ok(
    !orvletGenerateImageRequestParamsSchema.safeParse({
      requestId: "agent-request",
      sessionId: "session",
      workspace: { workspacePath: "/workspace", workspaceKey: "/workspace" },
      prompt: "a blue glass flower",
      loras: valid.loras,
    }).success,
  );
});

test("the media service forwards guidance and per-LoRA scales without changing their values", async () => {
  await withEngine(async (seen) => {
    assert.deepEqual(seen, {
      prompt: "a blue glass flower",
      response_format: "b64_json",
      steps: 28,
      seed: 7,
      guidance_scale: 3.5,
      loras: [
        { path: "/Users/test/Adapters/style.safetensors", scale: 0.75 },
        { path: "/Users/test/Adapters/light.safetensors", scale: -0.25 },
      ],
    });
  });
});


test("LoRA and guidance boundary rejects non-finite, NUL, duplicate and unknown inputs without widening agent authority", () => {
  const valid = { requestId: crypto.randomUUID(), prompt: "flower", loras: [{ path: "/tmp/a.safetensors", scale: 1 }] };
  for (const loras of [
    [{ path: "/tmp/a\0.safetensors", scale: 1 }],
    [{ path: "/tmp/a.safetensors", scale: Infinity }],
    [{ path: "/tmp/a.safetensors", scale: 1, unknown: true }],
    [valid.loras[0], valid.loras[0]],
    [{ path: "/" + "é".repeat(2048) + ".safetensors", scale: 1 }],
  ]) assert.equal(engineImageGenerateRequestSchema.safeParse({ ...valid, loras }).success, false);
  for (const guidanceScale of [Infinity, NaN, -0.01])
    assert.equal(engineImageGenerateRequestSchema.safeParse({ ...valid, guidanceScale }).success, false);
  const agent = { requestId: "request", sessionId: "session", workspace: { workspacePath: "/fixture", workspaceKey: "/fixture" }, prompt: "flower" };
  assert.equal(orvletGenerateImageRequestParamsSchema.safeParse(agent).success, true);
  assert.equal(orvletGenerateImageRequestParamsSchema.safeParse({ ...agent, guidanceScale: 3.5 }).success, false);
  assert.equal(orvletGenerateImageRequestParamsSchema.safeParse({ ...agent, loras: [] }).success, false);
});

test("invalid adapter selection is refused before resolving an endpoint or sending HTTP", async () => {
  let resolved = 0;
  const media = createOrvletEngineMediaService({ endpoint: async () => { resolved++; return null; } });
  await assert.rejects(media.generateImage({ prompt: "flower", responseFormat: "url", loras: [{ path: "relative.safetensors", scale: 1 }] }), /Invalid guidance/u);
  await assert.rejects(media.generateImage({ prompt: "flower", responseFormat: "url", guidanceScale: NaN }), /Invalid guidance/u);
  assert.equal(resolved, 0);
});
