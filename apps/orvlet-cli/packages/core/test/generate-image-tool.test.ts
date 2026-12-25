// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/generate-image-tool.test.ts
// GenerateImage (specs/orvlet-engine-images.md): registration, Write-category permission for the
// destination path, and the handler against a fake ImageGenerationPort and a real file system.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GenerateImageOutputSchema,
  type CollaborationMode,
  type ImageGenerationPort,
  type PermissionRuleset,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService, type PermissionContext } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { formatGenerateImageModelContent, generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

function decide(input: unknown, mode: CollaborationMode, rules?: PermissionRuleset) {
  const context: PermissionContext = {
    toolName: "GenerateImage",
    input,
    riskLevel: "medium",
    mode,
    workingDirectory: "/repo",
  };
  const capability = resolveRuntimePermissionCapability(generateImageToolEntry, input, {} as never);
  return new PermissionService().checkPermission(context, capability, rules ?? null);
}

function registered(includeGenerateImage: boolean | undefined): string[] {
  const names: string[] = [];
  registerBuiltInTools(
    { register: (entry: ToolEntry) => names.push(entry.metadata.name) },
    includeGenerateImage === undefined ? {} : { includeGenerateImage },
  );
  return names;
}

test("GenerateImage is registered only when the Host offers it", () => {
  assert.ok(registered(true).includes("GenerateImage"));
  assert.ok(!registered(false).includes("GenerateImage"));
  assert.ok(!registered(undefined).includes("GenerateImage"));
});

test("GenerateImage declares Write's permission category for its path", () => {
  assert.equal(generateImageToolEntry.permission.permission, "edit");
  assert.deepEqual(generateImageToolEntry.permission.patternSources, ["path"]);
  assert.equal(generateImageToolEntry.metadata.readOnly, false);
  assert.equal(generateImageToolEntry.metadata.sideEffectScope, "workspace");
  assert.equal(generateImageToolEntry.metadata.needsApproval, true);
});

function decideWrite(filePath: string, mode: CollaborationMode, rules?: PermissionRuleset) {
  const input = { file_path: filePath, content: "x" };
  const context: PermissionContext = { toolName: "Write", input, riskLevel: "medium", mode, workingDirectory: "/repo" };
  const capability = resolveRuntimePermissionCapability(writeToolEntry, input, {} as never);
  return new PermissionService().checkPermission(context, capability, rules ?? null);
}

test("GenerateImage decides exactly like Write for the same path in every mode", () => {
  const input = { prompt: "a fox", path: "art/fox.png" };
  const rules: (PermissionRuleset | undefined)[] = [
    undefined,
    { version: 1, deny: [{ toolName: "Edit", ruleContent: "art/*" }] },
    { version: 1, allow: [{ toolName: "Edit", ruleContent: "art/*" }] },
    { version: 1, ask: [{ toolName: "Edit", ruleContent: "art/fox.png" }] },
  ];
  for (const mode of ["plan", "build", "edit", "auto", "yolo"] as const) {
    for (const ruleset of rules) {
      assert.equal(
        decide(input, mode, ruleset).decision,
        decideWrite("art/fox.png", mode, ruleset).decision,
        `${mode} ${JSON.stringify(ruleset)}`,
      );
    }
  }
});

test("GenerateImage asks in Ask before changes, is refused in plan mode, and follows Edit path rules", () => {
  const input = { prompt: "a fox", path: "art/fox.png" };
  assert.equal(decide(input, "build").decision, "ask", "asks before writing");
  assert.notEqual(decide(input, "plan").decision, "allow", "plan mode never writes");
  assert.equal(decide(input, "yolo").decision, "allow", "Full access writes without asking");

  const deny: PermissionRuleset = { version: 1, deny: [{ toolName: "Edit", ruleContent: "art/*" }] };
  assert.equal(decide(input, "edit", deny).decision, "deny", "an Edit deny rule covers the path");
  assert.equal(decide({ prompt: "a fox", path: "./art/../art/fox.png" }, "edit", deny).decision, "deny");
  assert.equal(decide({ prompt: "a fox", path: "/repo/art/fox.png" }, "edit", deny).decision, "deny");
  assert.notEqual(decide({ prompt: "a fox", path: "other/fox.png" }, "edit", deny).decision, "deny");

  const allow: PermissionRuleset = { version: 1, allow: [{ toolName: "Edit", ruleContent: "art/*" }] };
  assert.equal(decide(input, "build", allow).decision, "allow", "an Edit allow rule covers the path");
  assert.equal(decide({ prompt: "x", path: "elsewhere/x.png" }, "build", allow).decision, "ask");
  const ownRule: PermissionRuleset = { version: 1, deny: [{ toolName: "GenerateImage", ruleContent: "art/fox.png" }] };
  assert.equal(decide(input, "edit", ownRule).decision, "deny");
});

test("GenerateImage input requires a .png path and bounded settings", () => {
  const schema = generateImageToolEntry.runtimeInputSchema!;
  assert.ok(schema.safeParse({ prompt: "a fox", path: "fox.png", size: "512x512", steps: 4, seed: 1 }).success);
  assert.ok(schema.safeParse({ prompt: "a fox", path: "fox.png", source_path: "source.png", mask_path: "mask.png", strength: 0.75 }).success);
  assert.ok(!schema.safeParse({ prompt: "a fox", path: "fox.jpg" }).success);
  assert.ok(!schema.safeParse({ prompt: "", path: "fox.png" }).success);
  assert.ok(!schema.safeParse({ prompt: "a fox", path: "fox.png", steps: 0 }).success);
  assert.ok(!schema.safeParse({ prompt: "a fox", path: "fox.png", mask_path: "mask.png" }).success);
  assert.ok(!schema.safeParse({ prompt: "a fox", path: "fox.png", source_path: "source.png", strength: 0 }).success);
  assert.ok(!schema.safeParse({ prompt: "a fox", path: "fox.png", extra: true }).success);
});

async function withWorkspace(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-generate-image-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function context(root: string, port?: ImageGenerationPort): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "sess_1",
    fileSystemPort: new NodeFileSystemAdapter(),
    ...(port ? { imageGenerationPort: port } : {}),
  } as unknown as ToolExecutionContext;
}

const port = (calls: unknown[]): ImageGenerationPort => ({
  async generate(input) {
    calls.push(input);
    return { png: PNG, width: 512, height: 512, seed: 7, steps: 4, model: "acme/tiny", seconds: 1.5 };
  },
});

test("GenerateImage writes a new PNG and never replaces a file", async () => {
  await withWorkspace(async (root) => {
    const calls: unknown[] = [];
    const output = GenerateImageOutputSchema.parse(
      await generateImageToolEntry.handler({ prompt: "a fox", path: "art/fox.png", seed: 7 }, context(root, port(calls))),
    );
    assert.equal(output.status, "success", JSON.stringify(output));
    assert.equal(output.absolutePath, join(root, "art/fox.png"));
    assert.deepEqual(new Uint8Array(await readFile(join(root, "art/fox.png"))), PNG);
    assert.equal((calls[0] as { seed?: number }).seed, 7);
    assert.match(formatGenerateImageModelContent(output), /Saved a 512×512 PNG to art\/fox\.png/u);

    await writeFile(join(root, "keep.png"), "original");
    const refused = GenerateImageOutputSchema.parse(
      await generateImageToolEntry.handler({ prompt: "a fox", path: "keep.png" }, context(root, port(calls))),
    );
    assert.equal(refused.status, "failed");
    assert.equal(await readFile(join(root, "keep.png"), "utf8"), "original");
    assert.equal(calls.length, 1, "an existing file is refused before generating");

    const outside = GenerateImageOutputSchema.parse(
      await generateImageToolEntry.handler({ prompt: "a fox", path: "../escape.png" }, context(root, port(calls))),
    );
    assert.equal(outside.status, "failed");
    const unavailable = GenerateImageOutputSchema.parse(
      await generateImageToolEntry.handler({ prompt: "a fox", path: "b.png" }, context(root)),
    );
    assert.equal(unavailable.status, "unavailable");
  });
});

test("GenerateImage reads PNG inputs through the file-system port and leaves them untouched", async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, "source.png"), PNG);
    await writeFile(join(root, "mask.png"), PNG);
    const calls: unknown[] = [];
    const output = GenerateImageOutputSchema.parse(
      await generateImageToolEntry.handler(
        {
          prompt: "a fox in snow",
          path: "edited.png",
          source_path: "source.png",
          mask_path: "mask.png",
          strength: 0.6,
        },
        context(root, port(calls)),
      ),
    );

    assert.equal(output.status, "success");
    const generated = calls[0] as { sourcePng?: Uint8Array; maskPng?: Uint8Array; strength?: number };
    assert.deepEqual(generated.sourcePng && new Uint8Array(generated.sourcePng), PNG);
    assert.deepEqual(generated.maskPng && new Uint8Array(generated.maskPng), PNG);
    assert.equal(generated.strength, 0.6);
    assert.deepEqual(new Uint8Array(await readFile(join(root, "source.png"))), PNG);
    assert.deepEqual(new Uint8Array(await readFile(join(root, "mask.png"))), PNG);
    assert.deepEqual(new Uint8Array(await readFile(join(root, "edited.png"))), PNG);
  });
});

test("GenerateImage refuses a non-PNG source before inference or output", async () => {
  await withWorkspace(async (root) => {
    await writeFile(join(root, "source.png"), "not a png");
    const calls: unknown[] = [];
    const output = GenerateImageOutputSchema.parse(
      await generateImageToolEntry.handler(
        { prompt: "a fox", path: "edited.png", source_path: "source.png" },
        context(root, port(calls)),
      ),
    );

    assert.equal(output.status, "failed");
    assert.match(output.error ?? "", /valid PNG/u);
    assert.equal(calls.length, 0);
    await assert.rejects(readFile(join(root, "edited.png")), { code: "ENOENT" });
  });
});
