// Run with: pnpm exec tsx --test tests/predictive-qualification-runtime.row1595.test.ts
// Runtime qualification-receipt loading (row 1595,
// specs/predictive-router-and-harness-rows1594-1596.md, "Runtime receipt loading"). Tiny fake
// checkpoints in temp directories; no models run, no network. The receipt is built through the
// same pure gate and hashing the runner uses, so only the loader's own checks can refuse it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolvePredictiveFirstTurn } from "../packages/shared/src/predictive-receipt.ts";
import {
  capabilityRegistryEntrySchema,
  predictiveRoutingSettingSchema,
} from "../packages/shared/src/predictive-routing.ts";
import {
  canonicalQualificationReceiptJson,
  deriveRegistryEntries,
  qualificationCandidateSchema,
  qualificationReceiptSchema,
  qualificationRevisionInput,
  QUALIFICATION_PROBE_KIND,
  type QualificationReceipt,
  type QualificationReceiptWithoutHash,
} from "../packages/shared/src/qualification-receipt.ts";
import {
  defaultQualificationReceiptsDir,
  loadQualificationRegistryEntries,
  qualificationRuntimeReceiptPath,
  withRuntimeQualificationRegistry,
} from "../packages/shared/src/qualification-receipt-node.ts";

const RUN_DATE = "2026-10-19";
const MODEL = { providerId: "mlx-community", modelId: "FakeLM-1B-4bit" };
const DIR_NAME = "mlx-community--FakeLM-1B-4bit";
const WEIGHT_BYTES = Buffer.from("fake-weights-v1", "utf8");

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

interface Fixture {
  root: string;
  modelsRoot: string;
  receiptDir: string;
  receipt: QualificationReceipt;
  receiptPath: string;
  weightPath: string;
}

/** A real on-disk checkpoint plus the honest receipt the runner would write for it. */
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "orvlet-qual-runtime-"));
  const modelsRoot = join(root, "models");
  const checkpoint = join(modelsRoot, DIR_NAME);
  const receiptDir = join(root, "qualification");
  mkdirSync(checkpoint, { recursive: true });
  mkdirSync(receiptDir, { recursive: true });
  const weightPath = join(checkpoint, "model.safetensors");
  writeFileSync(weightPath, WEIGHT_BYTES);
  writeFileSync(join(checkpoint, "config.json"), "{}");
  writeFileSync(join(checkpoint, "tokenizer.json"), "{}");
  const weights = [
    { file: "model.safetensors", bytes: WEIGHT_BYTES.length, sha256: sha256Hex(WEIGHT_BYTES) },
  ];
  const candidate = qualificationCandidateSchema.parse({
    candidateId: `${MODEL.providerId}/${MODEL.modelId}`,
    localDirName: DIR_NAME,
    status: "qualified",
    reasons: ["load, stream and cancel probes passed with measured speed"],
    revision: `sha256:${sha256Hex(qualificationRevisionInput(weights))}`,
    source: "https://huggingface.co/mlx-community/FakeLM-1B-4bit",
    weights,
    config: { modelType: "fake", architectures: ["FakeForCausalLM"], contextWindow: 4096 },
    probes: {
      load: { status: "pass", loadMs: 100 },
      stream: {
        status: "pass",
        ttftMs: 50,
        outputTokensPerSecond: 200,
        generationTokens: 64,
        promptTokens: 29,
        finishReason: "length",
        outputTextSha256: "b".repeat(64),
      },
      cancel: { status: "pass", responsesBeforeCancel: 3, elapsedMs: 40 },
      memory: { status: "pass", peakMemoryBytes: 1_000_000 },
      tools: { status: "not-run", reason: "no tool harness" },
      quality: { status: "not-run", reason: "no quality probe defined" },
    },
  });
  const withoutHash: QualificationReceiptWithoutHash = {
    schemaVersion: 1,
    kind: "predictive-qualification",
    runDate: RUN_DATE,
    runner: {
      name: "scripts/qualify-local-models-row1594.ts",
      probeKind: QUALIFICATION_PROBE_KIND,
      modelsRoot,
      sizeBoundBytes: 8 * 1024 * 1024 * 1024,
      probeTimeoutMs: 180_000,
      streamMaxTokens: 64,
      cancelMaxTokens: 256,
      cancelAfterResponses: 3,
    },
    environment: { platform: "test", arch: "arm64" },
    candidates: [candidate],
    registryEntries: deriveRegistryEntries([candidate], RUN_DATE),
    summary: { considered: 1, qualified: 1, notQualified: 0, notRun: 0 },
  };
  const receipt = qualificationReceiptSchema.parse({
    ...withoutHash,
    contentHash: `sha256:${sha256Hex(canonicalQualificationReceiptJson(withoutHash))}`,
  });
  const receiptPath = qualificationRuntimeReceiptPath(receiptDir, RUN_DATE);
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { root, modelsRoot, receiptDir, receipt, receiptPath, weightPath };
}

function withFixture(run: (f: Fixture) => Promise<void>): () => Promise<void> {
  return async () => {
    const f = fixture();
    try {
      await run(f);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  };
}

test(
  "a valid receipt qualifies its model in the live registry and routes",
  withFixture(async (f) => {
    const entries = await loadQualificationRegistryEntries({ dir: f.receiptDir });
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0]!.model, MODEL);
    assert.equal(entries[0]!.revision, f.receipt.candidates[0]!.revision);

    const setting = await withRuntimeQualificationRegistry(
      predictiveRoutingSettingSchema.parse({ enabled: true }),
      { dir: f.receiptDir },
    );
    const manualModel = { providerId: "fixture", modelId: "fixture-model" };
    const resolution = resolvePredictiveFirstTurn({
      setting,
      prompt: "Write a short essay about rain",
      candidates: [manualModel, MODEL],
      manualModel,
      at: 42,
    });
    assert.equal(resolution.routed, true, "the receipt-qualified model is the live pick");
    assert.deepEqual(resolution.model, MODEL);
    assert.equal(
      resolution.receipt?.candidates.find((row) => row.model.modelId === MODEL.modelId)?.masked,
      undefined,
    );
  }),
);

test(
  "a tampered receipt (content hash no longer matches) loads nothing",
  withFixture(async (f) => {
    const tampered = JSON.parse(JSON.stringify(f.receipt)) as Record<string, unknown>;
    const [candidate] = tampered.candidates as Array<Record<string, unknown>>;
    (candidate!.probes as Record<string, Record<string, unknown>>).stream!.ttftMs = 1;
    writeFileSync(f.receiptPath, JSON.stringify(tampered));
    assert.deepEqual(await loadQualificationRegistryEntries({ dir: f.receiptDir }), []);
  }),
);

test(
  "a smuggled entry under a recomputed hash loads nothing",
  withFixture(async (f) => {
    const { contentHash: _hash, ...withoutHash } = f.receipt;
    const smuggled = qualificationReceiptSchema.parse({
      ...withoutHash,
      registryEntries: [
        ...withoutHash.registryEntries,
        capabilityRegistryEntrySchema.parse({
          model: { providerId: "cloud", modelId: "never-probed-1" },
          revision: "rev-made-up",
          source: "https://example.com/model-card",
          qualifiedAt: RUN_DATE,
          location: "cloud",
          contextWindow: 32_768,
          modalities: ["text"],
          supportsTools: true,
        }),
      ],
      contentHash: `sha256:${"0".repeat(64)}`,
    });
    const rehashed = {
      ...smuggled,
      contentHash: `sha256:${sha256Hex(canonicalQualificationReceiptJson(smuggled))}`,
    };
    writeFileSync(f.receiptPath, JSON.stringify(rehashed));
    assert.deepEqual(
      await loadQualificationRegistryEntries({ dir: f.receiptDir }),
      [],
      "entries the gate does not derive never enter the registry, valid hash or not",
    );
  }),
);

test(
  "a stale on-disk revision does not qualify",
  withFixture(async (f) => {
    writeFileSync(f.weightPath, Buffer.from("fake-weights-v2-changed", "utf8"));
    assert.deepEqual(await loadQualificationRegistryEntries({ dir: f.receiptDir }), []);
  }),
);

test(
  "a missing checkpoint does not qualify",
  withFixture(async (f) => {
    rmSync(join(f.modelsRoot, DIR_NAME), { recursive: true, force: true });
    assert.deepEqual(await loadQualificationRegistryEntries({ dir: f.receiptDir }), []);
  }),
);

test("an absent receipt directory is an empty registry, no crash", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-qual-absent-"));
  try {
    assert.deepEqual(
      await loadQualificationRegistryEntries({ dir: join(root, "no-such-dir") }),
      [],
    );
    const setting = predictiveRoutingSettingSchema.parse({ enabled: true });
    assert.equal(
      await withRuntimeQualificationRegistry(setting, { dir: join(root, "no-such-dir") }),
      setting,
      "nothing loaded leaves the setting untouched",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a garbage file beside a valid receipt does not block it",
  withFixture(async (f) => {
    writeFileSync(join(f.receiptDir, "notes.json"), "this is not a receipt");
    writeFileSync(join(f.receiptDir, "broken.json"), "{");
    const entries = await loadQualificationRegistryEntries({ dir: f.receiptDir });
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0]!.model, MODEL);
  }),
);

test(
  "setting off or absent: untouched, receipts are not merged",
  withFixture(async (f) => {
    const off = predictiveRoutingSettingSchema.parse({ enabled: false });
    assert.equal(await withRuntimeQualificationRegistry(off, { dir: f.receiptDir }), off);
    assert.equal(await withRuntimeQualificationRegistry(undefined, { dir: f.receiptDir }), undefined);
    const resolution = resolvePredictiveFirstTurn({
      setting: off,
      prompt: "Write a short essay about rain",
      candidates: [MODEL],
      manualModel: { providerId: "fixture", modelId: "fixture-model" },
      at: 42,
    });
    assert.equal(resolution.routed, false);
    assert.equal(resolution.receipt, undefined, "off writes no receipt, exactly as before");
  }),
);

test(
  "an inline setting entry wins over a receipt entry for the same model",
  withFixture(async (f) => {
    const inline = capabilityRegistryEntrySchema.parse({
      model: MODEL,
      revision: "rev-inline-user-entry",
      source: "https://example.com/model-card",
      qualifiedAt: RUN_DATE,
      location: "local",
      contextWindow: 32_768,
      modalities: ["text"],
      supportsTools: true,
    });
    const setting = await withRuntimeQualificationRegistry(
      predictiveRoutingSettingSchema.parse({ enabled: true, registry: [inline] }),
      { dir: f.receiptDir },
    );
    assert.equal(setting!.registry!.length, 1);
    assert.equal(setting!.registry![0]!.revision, "rev-inline-user-entry");
  }),
);

test("the runtime directory follows the Orvlet data-root convention", () => {
  assert.equal(
    defaultQualificationReceiptsDir({ ORVLET_DATA_BASE_DIR: "/tmp/base" } as NodeJS.ProcessEnv),
    join("/tmp/base", ".orvlet", "qualification"),
  );
  assert.ok(
    defaultQualificationReceiptsDir({} as NodeJS.ProcessEnv).endsWith(
      join(".orvlet", "qualification"),
    ),
  );
  assert.ok(
    qualificationRuntimeReceiptPath("/tmp/q", RUN_DATE).endsWith(
      `predictive-qualification-row1594-${RUN_DATE}.json`,
    ),
    "the runtime copy keeps the repo-doc receipt file name",
  );
});
