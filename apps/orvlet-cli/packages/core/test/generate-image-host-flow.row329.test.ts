// Row 329: exercise the real GenerateImage permission, protocol port, Host generator, engine
// service and workspace write path together. The engine HTTP endpoint is a loopback fixture; no
// model is loaded and the test proves the approval boundary before any image request is sent.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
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

const TOKEN = "b".repeat(64);
// A 512×512 PNG header: the engine client checks the IHDR size against the request.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0, 0, 0, 2, 0, 8, 2, 0, 0, 0]);
const ANSWER = JSON.stringify({
  created: 1,
  model: "fixture/tiny-sd",
  data: [{ seed: 23, b64_json: PNG.toString("base64") }],
  size: "512x512",
  steps: 4,
  output_format: "png",
  timings: { generation_seconds: 0.25, load_seconds: 0.1 },
});

async function withEngine(run: (baseUrl: string, requests: Record<string, unknown>[]) => Promise<void>): Promise<void> {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(request.url, "/v1/images/generations");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(ANSWER);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}/v1`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function withWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-generate-image-row329-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("GenerateImage approval gates the Host request and the new workspace PNG write", async () => {
  await withEngine(async (baseUrl, engineRequests) => {
    await withWorkspace(async (workspaceRoot) => {
      const media = createOrvletEngineMediaService({
        endpoint: async () => ({ baseUrl, token: TOKEN, generation: 1 }),
      });
      const hostGenerator = createAgentImageGenerator(media, async () => "fixture/tiny-sd");
      const workspace = { workspacePath: workspaceRoot, workspaceKey: workspaceRoot };
      const hostRequests: Array<{ method: string; sessionId: string; workspace: unknown }> = [];
      const imageGenerationPort = createProtocolImageGenerationPort(
        {
          async requestClient(method: string, params: unknown, responseSchema: { parse(value: unknown): unknown }, options: { signal?: AbortSignal }) {
            assert.equal(method, orvletProtocolMethods.interactionGenerateImage);
            const parsed = orvletGenerateImageRequestParamsSchema.parse(params);
            hostRequests.push({ method, sessionId: parsed.sessionId, workspace: parsed.workspace });
            // The same request mapping OrvletAgentService uses for `interaction/generateImage`.
            const response = await hostGenerator(
              agentImageRequestFromParams(parsed, parsed.workspace, options.signal ?? new AbortController().signal),
            );
            return responseSchema.parse(response);
          },
        } as never,
        workspace,
      );

      const registry = createToolRegistry();
      registry.register(generateImageToolEntry);
      const approvalRequests: PermissionBrokerRequest[] = [];
      const timeline: string[] = [];
      let approval: "allow" | "deny" = "deny";
      const executor = new ToolExecutorImpl({
        registry,
        permissionService: new PermissionService(),
        permissionBroker: {
          requestPermission: async (request) => {
            approvalRequests.push(request);
            timeline.push(`approval:${approval}`);
            return approval === "allow" ? { decision: "allow", reason: "Approved once" } : { decision: "deny", reason: "Denied by the user" };
          },
        },
        emitEvent: async () => undefined,
        sessionId: "session-row329" as SessionId,
        sessionStore: {
          getSession: async () => ({ projectID: "project-row329" }),
          getProjectPermission: async () => null,
          saveProjectPermission: async () => null,
        } as never,
        fileSystemPort: new NodeFileSystemAdapter(),
        imageGenerationPort: {
          async generate(request) {
            timeline.push("host-request");
            return imageGenerationPort.generate(request);
          },
        },
        workingDirectory: workspaceRoot,
        workspaceRoot,
        mode: "build",
      });
      let callIndex = 0;
      const call = () => executor.execute({
        id: `call-row329-${callIndex++}`,
        name: "GenerateImage",
        input: { prompt: "a fox under a tree", path: "art/fox.png", size: "512x512", steps: 4, seed: 23 },
      });

      const denied = await call();
      assert.equal(denied.success, false);
      assert.deepEqual(timeline, ["approval:deny"]);
      assert.equal(engineRequests.length, 0, "a denied destination write never reaches the local inference endpoint");
      assert.equal(hostRequests.length, 0, "the owner Host is not asked before the Write permission is approved");
      assert.equal(approvalRequests.length, 1);
      assert.equal(approvalRequests[0]?.toolName, "GenerateImage");
      assert.equal(approvalRequests[0]?.sideEffectScope, "workspace");
      assert.deepEqual(approvalRequests[0]?.input, {
        prompt: "a fox under a tree",
        path: "art/fox.png",
        size: "512x512",
        steps: 4,
        seed: 23,
      });
      await assert.rejects(readFile(join(workspaceRoot, "art", "fox.png")));

      approval = "allow";
      timeline.length = 0;
      const allowed = await call();
      assert.equal(allowed.success, true);
      assert.deepEqual(timeline, ["approval:allow", "host-request"]);
      assert.equal(engineRequests.length, 1);
      assert.deepEqual(engineRequests[0], {
        prompt: "a fox under a tree",
        response_format: "b64_json",
        n: 1,
        size: "512x512",
        steps: 4,
        seed: 23,
      });
      assert.deepEqual(hostRequests, [
        {
          method: orvletProtocolMethods.interactionGenerateImage,
          sessionId: "session-row329",
          workspace: { workspacePath: workspaceRoot, workspaceKey: workspaceRoot },
        },
      ]);
      assert.deepEqual(await readFile(join(workspaceRoot, "art", "fox.png")), PNG);
    });
  });
});
