// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/generate-image-control-row1282.test.ts
// GenerateImage ControlNet input (specs/orvlet-engine-controlnet-row1282-v153.md): control_path is
// read only after its own Read permission, forwarded with its type, and never combined with an edit.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, PermissionRuleset, SessionId } from "@orvlet/contracts";
import { GenerateImageInputSchema } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { formatGenerateImageModelContent, generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const CONTROL = { model: "orvlet/lllyasviel--control_v11p_sd15_canny", type: "canny" as const, scale: 0.8 };

async function withWorkspace(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-generate-image-control-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function createExecutor(root: string, rules: PermissionRuleset, answer: () => "allow" | "deny") {
  const registry = createToolRegistry();
  registry.register(readToolEntry);
  registry.register(generateImageToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const generated: unknown[] = [];
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: answer(), reason: "Answered for this call" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => input.permission,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    imageGenerationPort: {
      generate: async (input) => {
        generated.push(input);
        return { png: PNG, width: 512, height: 512, seed: 3, steps: 20, model: "orvlet/sd15", seconds: 0.1, control: CONTROL };
      },
    },
    mode: "build",
  });
  return { generated, requests, run: (input: unknown) => executor.execute({ id: "call_generate_image", name: "GenerateImage", input }) };
}

test("control_path is read after its own Read approval and forwarded with type, model and scale", async () => {
  await withWorkspace(async (root) => {
    const controlPath = join(root, "edges.png");
    await writeFile(controlPath, PNG);
    const run = createExecutor(
      root,
      { version: 1, allow: [{ toolName: "Edit", ruleContent: "output.png" }], ask: [{ toolName: "Read", ruleContent: controlPath }] },
      () => "allow",
    );
    const result = await run.run({
      prompt: "a stone garden",
      path: "output.png",
      control_path: "edges.png",
      control_type: "canny",
      control_model: CONTROL.model,
      control_scale: 0.8,
    });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(run.requests.map((request) => request.toolName), ["Read"]);
    assert.equal((run.requests[0]!.input as { file_path?: string }).file_path, controlPath);
    const forwarded = run.generated[0] as { control?: { png: Uint8Array; type: string; model?: string; scale?: number }; sourcePng?: unknown };
    assert.deepEqual(forwarded.control && new Uint8Array(forwarded.control.png), PNG);
    assert.equal(forwarded.control?.type, "canny");
    assert.equal(forwarded.control?.model, CONTROL.model);
    assert.equal(forwarded.control?.scale, 0.8);
    assert.equal(forwarded.sourcePng, undefined);
    assert.deepEqual(new Uint8Array(await readFile(controlPath)), PNG, "the control image is never changed");
    const output = result.output as Parameters<typeof formatGenerateImageModelContent>[0];
    assert.match(formatGenerateImageModelContent(output), /canny ControlNet orvlet\/lllyasviel--control_v11p_sd15_canny at scale 0\.8/u);
  });
});

test("a Read deny for control_path stops the call before inference, despite the Edit allow", async () => {
  await withWorkspace(async (root) => {
    const controlPath = join(root, "edges.png");
    await writeFile(controlPath, PNG);
    const run = createExecutor(
      root,
      { version: 1, allow: [{ toolName: "Edit", ruleContent: "output.png" }], deny: [{ toolName: "Read", ruleContent: controlPath }] },
      () => "allow",
    );
    const result = await run.run({ prompt: "a fox", path: "output.png", control_path: "edges.png", control_type: "depth" });
    assert.equal(result.success, false);
    assert.match(result.error?.message ?? "", /control_path/u);
    assert.equal(run.generated.length, 0);
    await assert.rejects(readFile(join(root, "output.png")), { code: "ENOENT" });
  });
});

test("the input schema keeps control fields together and apart from edits", () => {
  const ok = GenerateImageInputSchema.safeParse({ prompt: "x", path: "a.png", control_path: "c.png", control_type: "lineart" });
  assert.equal(ok.success, true);
  for (const input of [
    { prompt: "x", path: "a.png", control_path: "c.png" },
    { prompt: "x", path: "a.png", control_type: "canny" },
    { prompt: "x", path: "a.png", control_model: "m" },
    // Pose is a supported condition since row 1572; an unknown condition is still refused.
    { prompt: "x", path: "a.png", control_path: "c.png", control_type: "segmentation" },
    { prompt: "x", path: "a.png", control_path: "c.png", control_type: "canny", control_scale: 3 },
    { prompt: "x", path: "a.png", control_path: "c.png", control_type: "canny", source_path: "s.png" },
  ]) {
    assert.equal(GenerateImageInputSchema.safeParse(input).success, false, JSON.stringify(input));
  }
  for (const type of ["canny", "lineart", "depth", "pose"]) {
    assert.equal(GenerateImageInputSchema.safeParse({ prompt: "x", path: "a.png", control_path: "c.png", control_type: type }).success, true, type);
  }
});
