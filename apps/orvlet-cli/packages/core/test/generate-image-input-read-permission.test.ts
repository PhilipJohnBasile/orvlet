// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/generate-image-input-read-permission.test.ts
// GenerateImage source and mask inputs use Read permission independently from the destination's
// Edit/Write category, including normal project asks and denies.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

async function withWorkspace(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-generate-image-read-permission-"));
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
        return { decision: answer(), reason: "Approved for this call" };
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
        return { png: PNG, width: 1, height: 1, seed: 3, steps: 2, model: "fake/local", seconds: 0.1 };
      },
    },
    mode: "build",
  });
  return {
    generated,
    requests,
    run: (input: unknown) => executor.execute({ id: "call_generate_image", name: "GenerateImage", input }),
  };
}

test("an Edit allow for the destination does not override a Read deny for the source", async () => {
  await withWorkspace(async (root) => {
    const sourcePath = join(root, "source.png");
    await writeFile(sourcePath, PNG);
    const run = createExecutor(
      root,
      {
        version: 1,
        allow: [{ toolName: "Edit", ruleContent: "output.png" }],
        deny: [{ toolName: "Read", ruleContent: sourcePath }],
      },
      () => "allow",
    );

    const result = await run.run({ prompt: "a fox", path: "output.png", source_path: "source.png" });

    assert.equal(result.success, false);
    assert.match(result.error?.message ?? "", /source_path/u);
    assert.equal(run.requests.length, 0, "the Edit allow skips the write prompt but cannot skip Read deny");
    assert.equal(run.generated.length, 0, "the handler never reads or forwards the denied source");
    await assert.rejects(readFile(join(root, "output.png")), { code: "ENOENT" });
  });
});

test("source and mask each receive Read approval before image generation", async () => {
  await withWorkspace(async (root) => {
    const sourcePath = join(root, "source.png");
    const maskPath = join(root, "mask.png");
    await writeFile(sourcePath, PNG);
    await writeFile(maskPath, PNG);
    const run = createExecutor(
      root,
      {
        version: 1,
        allow: [{ toolName: "Edit", ruleContent: "output.png" }],
        ask: [
          { toolName: "Read", ruleContent: sourcePath },
          { toolName: "Read", ruleContent: maskPath },
        ],
      },
      () => "allow",
    );

    const result = await run.run({
      prompt: "a fox",
      path: "output.png",
      source_path: "source.png",
      mask_path: "mask.png",
    });

    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(run.requests.map((request) => request.toolName), ["Read", "Read"]);
    assert.deepEqual(
      run.requests.map((request) => (request.input as { file_path?: string }).file_path),
      [sourcePath, maskPath],
    );
    assert.equal(run.generated.length, 1);
    const forwarded = run.generated[0] as { sourcePng?: Uint8Array; maskPng?: Uint8Array };
    assert.deepEqual(forwarded.sourcePng && new Uint8Array(forwarded.sourcePng), PNG);
    assert.deepEqual(forwarded.maskPng && new Uint8Array(forwarded.maskPng), PNG);
    assert.deepEqual(new Uint8Array(await readFile(sourcePath)), PNG);
    assert.deepEqual(new Uint8Array(await readFile(maskPath)), PNG);
    assert.deepEqual(new Uint8Array(await readFile(join(root, "output.png"))), PNG);
  });
});

test("a source symlink that resolves outside the workspace is refused before Read or inference", async () => {
  const parent = await mkdtemp(join(tmpdir(), "orvlet-generate-image-read-boundary-"));
  const root = join(parent, "workspace");
  const outside = join(parent, "outside.png");
  try {
    await mkdir(root);
    await writeFile(outside, PNG);
    await symlink(outside, join(root, "source.png"));
    const run = createExecutor(
      root,
      { version: 1, allow: [{ toolName: "Edit", ruleContent: "output.png" }] },
      () => "allow",
    );

    const result = await run.run({ prompt: "a fox", path: "output.png", source_path: "source.png" });

    assert.equal(result.success, false);
    assert.match(result.error?.message ?? "", /symbolic links to outside files are refused/u);
    assert.equal(run.requests.length, 0, "the confined path fails before creating a Read prompt");
    assert.equal(run.generated.length, 0, "outside bytes never reach the image generator");
    await assert.rejects(readFile(join(root, "output.png")), { code: "ENOENT" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
