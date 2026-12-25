// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { engineEvaluatorOptions } from "../src/main/weight-space/weightSpaceEngineEvaluator.js";
import { runWspKldQuantizeSession, verifyWspKldReceipt } from "@orvlet/services/weight-space/wspKldQuantizeService";
import { orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import { weightSpaceRequestSchema } from "@orvlet/shared/weight-space";
import { answerOrvletEngineRequest } from "../src/main/orvletEngineRequests.js";
import type { OrvletEngineSupervisor } from "../src/main/orvletEngine.js";
import { assertDistillationCompletionsFiles } from "../src/main/training/teacherDistillationV153.js";
import { StudioProjects } from "../src/main/training/studioProjectsS1.js";
import { handleWeightSpaceRequest } from "../src/main/weight-space/weightSpaceHandler.js";

function tinySafetensors(): Buffer {
  const tensor = Buffer.alloc(2 * 4 * 4);
  for (let i = 0; i < 8; i += 1) tensor.writeFloatLE((i + 1) * 0.25, i * 4);
  const header = Buffer.from(
    JSON.stringify({ __metadata__: { format: "pt" }, w: { dtype: "F32", shape: [2, 4], data_offsets: [0, tensor.byteLength] } }),
    "utf8",
  );
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.byteLength));
  return Buffer.concat([prefix, header, tensor]);
}

test("engine requests forward targeted unload(model), parse residentSlots, and preserve explicit empty files: []", async () => {
  const unloadCalls: Array<string | undefined> = [];
  const libraryCalls: Array<{ op: string; params: Record<string, unknown> | undefined }> = [];

  const downloadFixture = {
    id: "dl-1",
    repository: "mlx-community/Qwen3-0.6B-4bit",
    revision: "a".repeat(40),
    format: "mlx",
    displayName: "Qwen3 0.6B",
    license: { id: "apache-2.0", name: "Apache 2.0", acceptance: "none", sha256: "b".repeat(64) },
    totalBytes: 100,
    destinationPath: "/tmp/models/qwen",
    phase: "queued",
    receivedBytes: 0,
    reusedBytes: 0,
    createdAt: 1,
    updatedAt: 1,
  };

  const statusParsed = orvletEngineStatusSchema.parse({
    state: "ready",
    loadedModels: 2,
    memory: {
      budgetBytes: 16e9,
      physicalBytes: 16e9,
      modelTensorBytes: 4e9,
      kvCacheBytes: 1e9,
      reservedBytes: 5e9,
      availableBytes: 11e9,
      mlxActiveBytes: 0,
      mlxCacheBytes: 0,
      mlxPeakBytes: 0,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    chip: null,
    requestsServed: 0,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 900,
    residentSlots: [
      {
        id: "slot-a",
        name: "Model A",
        format: "mlx",
        alias: "a",
        sizeBytes: 2e9,
        contextTokens: 8192,
        selected: true,
        keepLoaded: true,
        idleUnloadSeconds: 900,
        busy: false,
      },
      {
        id: "slot-b",
        name: "Model B",
        format: "gguf",
        sizeBytes: 2e9,
        contextTokens: 4096,
        selected: false,
        keepLoaded: false,
        idleUnloadSeconds: 900,
        busy: false,
      },
    ],
  });
  assert.equal(statusParsed.residentSlots?.length, 2);

  const supervisor = {
    state: () => ({ process: "running" as const, desired: "running" as const, generation: 1, status: statusParsed }),
    async unload(model?: string) {
      unloadCalls.push(model);
      return { process: "running" as const, desired: "running" as const, generation: 1 };
    },
    async library(op: string, params?: Record<string, unknown>) {
      libraryCalls.push({ op, params });
      return downloadFixture;
    },
  } as unknown as OrvletEngineSupervisor;

  await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: "11111111-1111-4111-8111-111111111111",
    operation: "unload",
    model: "slot-a",
  });
  await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: "11111111-1111-4111-8111-111111111112",
    operation: "unload",
  });
  assert.deepEqual(unloadCalls, ["slot-a", undefined]);

  await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: "11111111-1111-4111-8111-111111111113",
    operation: "startDownload",
    repository: "mlx-community/Qwen3-0.6B-4bit",
    format: "mlx",
    files: [],
  });
  await answerOrvletEngineRequest(supervisor, {
    type: "orvlet-engine-request",
    requestId: "11111111-1111-4111-8111-111111111114",
    operation: "startDownload",
    repository: "mlx-community/Qwen3-0.6B-4bit",
    format: "mlx",
  });
  assert.deepEqual(libraryCalls[0]?.params?.files, []);
  assert.equal("files" in (libraryCalls[1]?.params ?? {}), false);
});

test("weightSpaceIpc refuses local project writes for remote workspaceIdentity while keeping local inspect independent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parity4-wsp-ipc-"));
  try {
    const checkpoint = join(dir, "w.safetensors");
    const workspacePath = join(dir, "local-workspace");
    await writeFile(checkpoint, tinySafetensors());

    const inspected = await handleWeightSpaceRequest(
      weightSpaceRequestSchema.parse({ op: "inspect", path: checkpoint }),
    );
    assert.equal(inspected.ok, true);
    assert.equal(inspected.inspection?.tensorCount, 1);

    await assert.rejects(
      () =>
        handleWeightSpaceRequest(
          weightSpaceRequestSchema.parse({
            op: "trace",
            path: checkpoint,
            workspacePath,
            workspaceIdentity: `remote:ssh://devbox:${workspacePath}`,
            trace: "notes",
            mode: "read",
          }),
        ),
      /Remote workspaces cannot write local Weight Space/u,
    );

    await assert.rejects(
      () =>
        handleWeightSpaceRequest(
          weightSpaceRequestSchema.parse({
            op: "apply",
            path: checkpoint,
            workspacePath,
            workspaceIdentity: `remote:ssh://devbox:${workspacePath}`,
            mode: "fix",
            edits: [{ tensor: "w", op: "zero", axis: "columns", from: 0, to: 1, factor: 0 }],
            failure: "test",
          }),
        ),
      /Remote workspaces cannot write local Weight Space/u,
    );

    await assert.rejects(
      () =>
        handleWeightSpaceRequest(
          weightSpaceRequestSchema.parse({
            op: "quantizeKld",
            path: checkpoint,
            workspacePath,
            workspaceIdentity: `remote:ssh://devbox:${workspacePath}`,
            targetBpw: 4,
            stepCap: 2,
          }),
        ),
      /Remote workspaces cannot write local Weight Space/u,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("distillation completions validator and StudioProjects enforce schema and duplicate/goal limits before launch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "parity4-distill-"));
  try {
    const validCompletions = join(dir, "valid.jsonl");
    const chatJsonl = join(dir, "chat.jsonl");
    const emptyCompletion = join(dir, "empty.jsonl");
    await writeFile(validCompletions, `${JSON.stringify({ prompt: "2+2?", completion: "4" })}\n`, "utf8");
    await writeFile(chatJsonl, `${JSON.stringify({ messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }] })}\n`, "utf8");
    await writeFile(emptyCompletion, `${JSON.stringify({ prompt: "2+2?", completion: "   " })}\n`, "utf8");

    await assertDistillationCompletionsFiles([validCompletions]);
    await assert.rejects(() => assertDistillationCompletionsFiles([chatJsonl]), /completions JSONL/u);
    await assert.rejects(() => assertDistillationCompletionsFiles([emptyCompletion]), /invalid/iu);

    const projects = new StudioProjects(join(dir, "projects.json"), () => 100);
    await assert.rejects(() => projects.create({ name: "valid-name", goal: "x".repeat(401) }));
    await projects.create({ name: "alpha", goal: "short goal" });
    await assert.rejects(() => projects.create({ name: "Alpha", goal: "dup" }), /already exists/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("engine adapter requires assets, supplies the exact recipe offline, and signs forward provenance only for a valid response", async () => {
  const root = await mkdtemp(join(tmpdir(), "wsp-engine-"));
  try {
    const checkpointPath = join(root, "model.safetensors");
    const binary = join(root, "orvlet-engine");
    const header = Buffer.from(JSON.stringify({ w: { dtype: "F32", shape: [4, 64], data_offsets: [0, 1024] } }));
    const prefix = Buffer.alloc(8);
    prefix.writeBigUInt64LE(BigInt(header.length));
    await writeFile(checkpointPath, Buffer.concat([prefix, header, Buffer.alloc(1024)]));
    await writeFile(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const request = JSON.parse(fs.readFileSync(args[5]));
if (args[1] !== "--wsp-logits" || process.env.HF_HUB_OFFLINE !== "1" || request.allocations[0].name !== "w" || request.shards[0] !== "model.safetensors") process.exit(2);
const bytes = Buffer.alloc(12 + 2 * request.probes.length * 8);
bytes.write("WSP1"); bytes.writeUInt32LE(request.probes.length, 4); bytes.writeUInt32LE(2, 8);
fs.writeFileSync(args[7], bytes);`, { mode: 0o700 });
    assert.deepEqual(await engineEvaluatorOptions(checkpointPath, binary), {});
    await writeFile(join(root, "config.json"), "{}");
    await writeFile(join(root, "tokenizer.json"), "{}");
    const options = { checkpointPath, workspacePath: root, targetBpw: 4.5, stepCap: 1, calibrationSet: "text-general" as const,
      ...await engineEvaluatorOptions(checkpointPath, binary) };
    const { receipt, receiptPath } = await runWspKldQuantizeSession(options);
    assert.equal(receipt.evaluator?.kind, "orvlet-engine-forward");
    assert.equal((await verifyWspKldReceipt(receiptPath!)).ok, true);
    await writeFile(binary, "#!/bin/sh\nexit 2\n");
    await assert.rejects(runWspKldQuantizeSession(options));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
