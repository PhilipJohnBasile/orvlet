// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/generate-media-tool.test.ts
// GenerateMedia (specs/media-creation-jobs.md): registration gate, schema refusals, and the handler
// against a fake MediaGenerationPort and a real file system.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GenerateMediaInputSchema, MediaGenerationUnavailableError, type MediaGenerationPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { formatGenerateMediaModelContent, generateMediaToolEntry } from "../src/tool/handlers/generate-media.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

function registered(includeGenerateMedia: boolean | undefined): string[] {
  const names: string[] = [];
  registerBuiltInTools(
    { register: (entry: ToolEntry) => names.push(entry.metadata.name) },
    includeGenerateMedia === undefined ? {} : { includeGenerateMedia },
  );
  return names;
}

function context(root: string, port?: MediaGenerationPort): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "sess_1",
    fileSystemPort: new NodeFileSystemAdapter(),
    ...(port ? { mediaGenerationPort: port } : {}),
  } as unknown as ToolExecutionContext;
}

test("GenerateMedia is registered only when the Host offers it and needs approval", () => {
  assert.ok(registered(true).includes("GenerateMedia"));
  assert.ok(!registered(false).includes("GenerateMedia"));
  assert.ok(!registered(undefined).includes("GenerateMedia"));
  assert.equal(generateMediaToolEntry.permission.needsApproval, true);
  assert.equal(generateMediaToolEntry.metadata.sideEffectScope, "workspace");
});

test("the input schema refuses control without an image reference and an image reference without control", () => {
  assert.equal(GenerateMediaInputSchema.safeParse({ prompt: "x", modality: "video", control_type: "pose" }).success, false);
  assert.equal(GenerateMediaInputSchema.safeParse({ prompt: "x", modality: "image", reference_path: "a.png" }).success, false);
  assert.equal(GenerateMediaInputSchema.safeParse({ prompt: "x", modality: "image", reference_path: "a.png", control_type: "pose" }).success, true);
  // Music is a modality since the media tool routes (specs/media-creation-jobs.md); an unknown one is refused.
  assert.equal(GenerateMediaInputSchema.safeParse({ prompt: "x", modality: "music" }).success, true);
  assert.equal(GenerateMediaInputSchema.safeParse({ prompt: "x", modality: "hologram" }).success, false);
  assert.equal(GenerateMediaInputSchema.safeParse({ prompt: "x", modality: "video", reference_path: "a.gif" }).success, false);
});

test("the handler sends the reference and settings, and reports the Host's artifacts or failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "generate-media-"));
  try {
    await writeFile(join(root, "first.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const calls: Parameters<MediaGenerationPort["generate"]>[0][] = [];
    const port: MediaGenerationPort = {
      async generate(input) {
        calls.push(input);
        return { jobId: "job-1", routeId: "local:command:ltx", model: "Lightricks/LTX-Video-0.9.1", artifacts: [{ path: ".orvlet/media/job-1/01-ltx.mp4", mime: "video/mp4", bytes: 10, sha256: "a".repeat(64) }] };
      },
    };
    const output = await generateMediaToolEntry.handler(
      { prompt: "a boat", modality: "video", size: "256x160", seed: 3, duration_seconds: 2, reference_path: "first.png" },
      context(root, port),
    );
    assert.equal((output as { status: string }).status, "success");
    assert.deepEqual(calls[0]?.settings, { width: 256, height: 160, seed: 3 });
    assert.equal(calls[0]?.reference?.name, "first.png");
    assert.equal(calls[0]?.durationSeconds, 2);
    assert.match(formatGenerateMediaModelContent(output), /\.orvlet\/media\/job-1\/01-ltx\.mp4/);
    const outside = await generateMediaToolEntry.handler(
      { prompt: "a boat", modality: "video", reference_path: "../outside.png" },
      context(root, port),
    );
    assert.equal((outside as { status: string }).status, "failed");
    const unavailable = await generateMediaToolEntry.handler(
      { prompt: "hi", modality: "audio" },
      context(root, { generate: async () => { throw new MediaGenerationUnavailableError(); } }),
    );
    assert.equal((unavailable as { status: string }).status, "unavailable");
    const missingPort = await generateMediaToolEntry.handler({ prompt: "hi", modality: "audio" }, context(root));
    assert.equal((missingPort as { status: string }).status, "unavailable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
