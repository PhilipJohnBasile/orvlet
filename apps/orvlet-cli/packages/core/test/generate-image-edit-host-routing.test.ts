// Image editing routed from the GenerateImage tool to the engine's image route
// (specs/orvlet-engine-image-editing.md). The real tool, permission flow, workspace file system,
// protocol port, protocol params schema, Host request mapping, Host generator and engine media
// client run together; only the engine HTTP endpoint is a loopback fixture, so no model loads.
// Regression: the Host generator used to drop `sourcePng`, `maskPng` and `strength`, so an edit
// reached the engine as an unrelated text-to-image request.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import type { GenerateImageOutput, PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createProtocolImageGenerationPort } from "../../bootstrap/src/orvlet-protocol/image-generation-port.ts";
import { orvletGenerateImageRequestParamsSchema } from "../../../../../packages/shared/src/engine-images.ts";
import { orvletProtocolMethods } from "../../../../../packages/shared/src/orvlet-protocol/index.ts";
import { createOrvletEngineMediaService } from "../../../../../packages/services/src/model-provider/orvletEngineMedia.ts";
import {
  agentImageRequestFromParams,
  createAgentImageGenerator,
} from "../../../../../packages/services/src/model-provider/agentImageGeneration.ts";

const TOKEN = "c".repeat(64);
/** The refusal EngineImageHost returns for an edit with a FLUX model (EngineImageHost.swift). */
const FLUX_REFUSAL =
  "'black-forest-labs/FLUX.1-schnell' supports text-to-image generation only. Choose a Stable Diffusion 1.x/2.x image model to edit a source image.";

/** A valid RGB PNG, so the bytes match what ImageIO would decode on the engine side. */
function png(side: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(side * (side * 3 + 1));
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) rows.set(pixel(x, y), y * (side * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const SOURCE = png(256, () => [40, 80, 160]);
const MASK = png(256, (x, y) => (x >= 64 && x < 192 && y >= 64 && y < 192 ? [255, 255, 255] : [0, 0, 0]));
const EDITED = png(256, (x, y) => (x >= 64 && x < 192 && y >= 64 && y < 192 ? [200, 30, 30] : [40, 80, 160]));

type EngineReply = { status: number; json: unknown };

async function withEngine(
  reply: (body: Record<string, unknown>) => EngineReply,
  run: (baseUrl: string, requests: Record<string, unknown>[]) => Promise<void>,
): Promise<void> {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(request.url, "/v1/images/generations");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      const answer = reply(body);
      response.writeHead(answer.status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(answer.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const success = (model: string, image: Buffer): EngineReply => ({
  status: 200,
  json: {
    created: 1,
    model,
    data: [{ seed: 42, b64_json: image.toString("base64") }],
    size: "256x256",
    steps: 4,
    output_format: "png",
    timings: { generation_seconds: 0.5 },
  },
});

interface Harness {
  call(input: Record<string, unknown>): Promise<{ success: boolean; output: GenerateImageOutput | undefined; error?: unknown }>;
  approvals: PermissionBrokerRequest[];
  hostRequests: Array<{ sourcePng: boolean; maskPng: boolean; strength?: number }>;
}

async function withHarness(baseUrl: string, model: string, run: (root: string, harness: Harness) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-image-edit-routing-"));
  const root = await realpath(base);
  try {
    await mkdir(join(root, "art"));
    await writeFile(join(root, "art", "source.png"), SOURCE);
    await writeFile(join(root, "art", "mask.png"), MASK);
    const media = createOrvletEngineMediaService({ endpoint: async () => ({ baseUrl, token: TOKEN, generation: 1 }) });
    const hostGenerator = createAgentImageGenerator(media, async () => model);
    const workspace = { workspacePath: root, workspaceKey: root };
    const hostRequests: Harness["hostRequests"] = [];
    // The Host side of `interaction/generateImage` as OrvletAgentService runs it: the strict params
    // schema, the workspace check, then the shared request mapping and the Host generator.
    const port = createProtocolImageGenerationPort(
      {
        async requestClient(method: string, params: unknown, responseSchema: { parse(value: unknown): unknown }, options: { signal?: AbortSignal }) {
          assert.equal(method, orvletProtocolMethods.interactionGenerateImage);
          const parsed = orvletGenerateImageRequestParamsSchema.parse(params);
          assert.deepEqual(parsed.workspace, workspace);
          const request = agentImageRequestFromParams(parsed, parsed.workspace, options.signal ?? new AbortController().signal);
          hostRequests.push({
            sourcePng: Boolean(request.sourcePng),
            maskPng: Boolean(request.maskPng),
            ...(request.strength !== undefined ? { strength: request.strength } : {}),
          });
          return responseSchema.parse(await hostGenerator(request));
        },
      } as never,
      workspace,
    );
    const registry = createToolRegistry();
    registry.register(readToolEntry);
    registry.register(generateImageToolEntry);
    const approvals: PermissionBrokerRequest[] = [];
    const executor = new ToolExecutorImpl({
      registry,
      permissionService: new PermissionService(),
      permissionBroker: {
        requestPermission: async (request) => {
          approvals.push(request);
          return { decision: "allow", reason: "Approved once" };
        },
      },
      emitEvent: async () => undefined,
      sessionId: "session-image-edit" as SessionId,
      sessionStore: {
        getSession: async () => ({ projectID: "project-image-edit" }),
        getProjectPermission: async () => null,
        saveProjectPermission: async () => null,
      } as never,
      fileSystemPort: new NodeFileSystemAdapter(),
      imageGenerationPort: port,
      workingDirectory: root,
      workspaceRoot: root,
      mode: "build",
    });
    let index = 0;
    await run(root, {
      approvals,
      hostRequests,
      async call(input) {
        const result = await executor.execute({ id: `call-image-edit-${index++}`, name: "GenerateImage", input });
        return {
          success: result.success,
          output: (result as { output?: GenerateImageOutput }).output,
          ...(result.success ? {} : { error: (result as { error?: unknown }).error }),
        };
      },
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a masked edit reaches the engine route with the exact source, mask and strength", async () => {
  await withEngine(() => success("segmind/tiny-sd", EDITED), async (baseUrl, engineRequests) => {
    await withHarness(baseUrl, "segmind/tiny-sd", async (root, harness) => {
      const result = await harness.call({
        prompt: "a red square in the middle",
        path: "art/edited.png",
        source_path: "art/source.png",
        mask_path: "art/mask.png",
        strength: 0.6,
        steps: 4,
        seed: 42,
      });
      assert.equal(result.success, true, JSON.stringify(result.error));
      assert.equal(result.output?.status, "success");
      assert.deepEqual(harness.hostRequests, [{ sourcePng: true, maskPng: true, strength: 0.6 }]);
      assert.equal(engineRequests.length, 1);
      assert.deepEqual(engineRequests[0], {
        prompt: "a red square in the middle",
        response_format: "b64_json",
        n: 1,
        steps: 4,
        seed: 42,
        image: SOURCE.toString("base64"),
        mask: MASK.toString("base64"),
        strength: 0.6,
      });
      // The destination Write is asked; in-workspace reads follow the default Read policy (no
      // prompt). Ask rules for the inputs are covered by generate-image-editing-review-row585.
      assert.deepEqual(harness.approvals.map((request) => request.toolName), ["GenerateImage"]);
      assert.deepEqual(await readFile(join(root, "art", "edited.png")), EDITED);
      assert.deepEqual(await readFile(join(root, "art", "source.png")), SOURCE, "the source is never changed");
      assert.deepEqual(await readFile(join(root, "art", "mask.png")), MASK, "the mask is never changed");
      assert.deepEqual((await readdir(join(root, "art"))).sort(), ["edited.png", "mask.png", "source.png"]);
    });
  });
});

test("an unmasked image-to-image edit sends the source and leaves strength to the engine default", async () => {
  await withEngine(() => success("segmind/tiny-sd", EDITED), async (baseUrl, engineRequests) => {
    await withHarness(baseUrl, "segmind/tiny-sd", async (root, harness) => {
      const result = await harness.call({ prompt: "make it warmer", path: "art/warm.png", source_path: "art/source.png" });
      assert.equal(result.success, true, JSON.stringify(result.error));
      assert.deepEqual(harness.hostRequests, [{ sourcePng: true, maskPng: false }]);
      assert.deepEqual(engineRequests[0], {
        prompt: "make it warmer",
        response_format: "b64_json",
        n: 1,
        image: SOURCE.toString("base64"),
      });
      assert.deepEqual(await readFile(join(root, "art", "warm.png")), EDITED);
    });
  });
});

test("a FLUX model's edit refusal reaches the tool result and no file is written; text-to-image still works", async () => {
  const reply = (body: Record<string, unknown>): EngineReply =>
    body.image !== undefined
      ? { status: 400, json: { error: { type: "invalid_request_error", message: FLUX_REFUSAL } } }
      : success("black-forest-labs/FLUX.1-schnell", EDITED);
  await withEngine(reply, async (baseUrl, engineRequests) => {
    await withHarness(baseUrl, "black-forest-labs/FLUX.1-schnell", async (root, harness) => {
      const refused = await harness.call({
        prompt: "replace the middle",
        path: "art/flux-edit.png",
        source_path: "art/source.png",
        mask_path: "art/mask.png",
      });
      const refusal = JSON.stringify(refused);
      assert.ok(refusal.includes("supports text-to-image generation only"), refusal);
      assert.notEqual(refused.output?.status, "success");
      await assert.rejects(readFile(join(root, "art", "flux-edit.png")), { code: "ENOENT" });
      assert.equal(engineRequests.length, 1);
      assert.equal(engineRequests[0]?.image, SOURCE.toString("base64"));

      const generated = await harness.call({ prompt: "a fox", path: "art/fox.png" });
      assert.equal(generated.success, true, JSON.stringify(generated.error));
      assert.equal(engineRequests[1]?.image, undefined);
      assert.deepEqual(await readFile(join(root, "art", "fox.png")), EDITED);
    });
  });
});

test("a mask without a source is refused before any Read approval, read or engine request", async () => {
  await withEngine(() => success("segmind/tiny-sd", EDITED), async (baseUrl, engineRequests) => {
    await withHarness(baseUrl, "segmind/tiny-sd", async (root, harness) => {
      const result = await harness.call({ prompt: "x", path: "art/out.png", mask_path: "art/mask.png" });
      assert.equal(result.success, false);
      // The input refinement runs in the handler, after the destination Write decision and before
      // any Read approval, read or Host request.
      assert.deepEqual(harness.approvals.map((request) => request.toolName).filter((name) => name === "Read"), []);
      assert.equal(harness.hostRequests.length, 0);
      assert.equal(engineRequests.length, 0);
      await assert.rejects(readFile(join(root, "art", "out.png")), { code: "ENOENT" });
    });
  });
});

test("the Host generator refuses a mask or strength without a source instead of generating", async () => {
  const calls: unknown[] = [];
  const generator = createAgentImageGenerator(
    { generateImage: async (request) => (calls.push(request), { model: "m", images: [], width: 1, height: 1, steps: 1, seconds: 0 }) },
    async () => "segmind/tiny-sd",
  );
  const workspace = { workspacePath: "/w", workspaceKey: "/w" };
  const signal = new AbortController().signal;
  for (const extra of [{ maskPng: MASK.toString("base64") }, { strength: 0.5 }]) {
    const response = await generator({ workspace, prompt: "x", signal, ...extra });
    assert.deepEqual(response, { ok: false, errorMessage: "A mask or strength needs a source image to edit." });
  }
  assert.equal(calls.length, 0);
});
