// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local service for bounded Weight-Space Programming KL-divergence mixed-precision quantization
// search (row 3273, specs/wsp-kld-quantization.md). Reads local checkpoints read-only, runs
// bounded search through a pluggable evaluator port, verifies metadata/shape integrity, and
// persists signed SHA-256 + Ed25519 receipts under .orvlet/weight-space/receipts/.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  canonicalWspKldReceiptJson,
  runWspKldQuantizationSearch,
  verifyWspKldRecipeIntegrity,
  WspKldError,
  type WspKldCalibrationSet,
  type WspKldEvaluator,
  type WspKldEvaluatorProvenance,
  type WspKldLogitBatch,
  type WspKldQuantizeResult,
  type WspKldReceipt,
  type WspKldRecipe,
  type WspKldTensorDescriptor,
} from "@orvlet/shared/wsp-kld-quantization";
import type { WeightReceiptVerification } from "@orvlet/shared/weight-space";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { CALIBRATION_CORPUS, createOfflineSafetensorsEvaluator, extractCheckpointTensors } from "./wspKldOfflineEvaluator.js";

const log = createServiceLogger("wsp-kld-quantize");


export interface WspKldEvaluatorPort {
  evaluate(context: {
    readonly checkpointPath: string;
    readonly calibrationSet: WspKldCalibrationSet;
    readonly shards: readonly string[];
    readonly probes: readonly string[];
    readonly manifest: readonly WspKldTensorDescriptor[];
    readonly recipe: WspKldRecipe;
  }): Promise<WspKldLogitBatch> | WspKldLogitBatch;
}

export interface RunWspKldQuantizeOptions {
  readonly checkpointPath: string;
  readonly workspacePath?: string;
  readonly targetBpw: number;
  readonly stepCap: number;
  readonly calibrationSet: WspKldCalibrationSet;
  readonly rebalanceEnabled?: boolean;
  readonly evaluator?: WspKldEvaluatorPort;
  readonly evaluatorProvenance?: WspKldEvaluatorProvenance;
  readonly now?: () => Date;
}

interface StoredSigningKey {
  version: 1;
  createdAt: string;
  publicKeyDer: string;
  privateKeyDer: string;
}

async function loadOrCreateWorkspaceKey(workspacePath: string): Promise<{ privateKey: KeyObject; publicKeyDer: Uint8Array }> {
  const keyFile = join(workspacePath, ".orvlet", "weight-space", "receipt-key.json");
  try {
    const stored = JSON.parse(await readFile(keyFile, "utf8")) as StoredSigningKey;
    return {
      privateKey: createPrivateKey({ key: Buffer.from(stored.privateKeyDer, "base64"), format: "der", type: "pkcs8" }),
      publicKeyDer: new Uint8Array(Buffer.from(stored.publicKeyDer, "base64")),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
  const stored: StoredSigningKey = {
    version: 1,
    createdAt: new Date().toISOString(),
    publicKeyDer: Buffer.from(publicKeyDer).toString("base64"),
    privateKeyDer: Buffer.from(privateKeyDer).toString("base64"),
  };
  await writeFile(keyFile, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  await chmod(keyFile, 0o600);
  return { privateKey, publicKeyDer: new Uint8Array(publicKeyDer) };
}

export function computeWspKldReceiptHash(unsigned: Omit<WspKldReceipt, "receiptHash" | "signature">): string {
  return createHash("sha256").update(canonicalWspKldReceiptJson(unsigned)).digest("hex");
}

function archiveStamp(at: Date): string {
  return at.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
}

export async function runWspKldQuantizeSession(options: RunWspKldQuantizeOptions): Promise<WspKldQuantizeResult> {
  if (!isAbsolute(options.checkpointPath)) throw new WspKldError("Checkpoint path must be an absolute path.");
  if (!options.checkpointPath.toLowerCase().endsWith(".safetensors")) {
    throw new WspKldError("QUANTIZE (WSP-KLD) requires a local .safetensors checkpoint.");
  }
  const { manifest, sampled, parameterCount, source } = await extractCheckpointTensors(options.checkpointPath);
  const evaluator: WspKldEvaluator = options.evaluator
    ? (recipe) =>
        options.evaluator!.evaluate({
          checkpointPath: options.checkpointPath,
          calibrationSet: options.calibrationSet,
          shards: source.shards,
          probes: CALIBRATION_CORPUS[options.calibrationSet],
          manifest,
          recipe,
        })
    : createOfflineSafetensorsEvaluator(sampled, options.calibrationSet);

  const search = await runWspKldQuantizationSearch({
    tensors: manifest,
    targetBpw: options.targetBpw,
    stepCap: options.stepCap,
    calibrationSet: options.calibrationSet,
    rebalanceEnabled: options.rebalanceEnabled ?? true,
    evaluator,
    abortOnEvaluationError: options.evaluatorProvenance?.kind === "orvlet-engine-forward",
  });
  await source.assertUnchanged();

  const finalCheck = verifyWspKldRecipeIntegrity(search.best.recipe, manifest);
  if (!finalCheck.ok) {
    throw new WspKldError(`Refusing unverified quantization recipe: ${finalCheck.mismatches[0]?.message ?? "integrity failure"}`);
  }

  const now = options.now ? options.now() : new Date();
  const unsigned: Omit<WspKldReceipt, "receiptHash" | "signature"> = {
    version: 1,
    kind: "wsp-kld-quantization",
    createdAt: now.toISOString(),
    source: {
      path: options.checkpointPath,
      sha256: source.sha256,
      bytes: source.bytes,
      tensorCount: manifest.length,
      parameterCount,
    },
    evaluator:
      (options.evaluator && options.evaluatorProvenance) ??
      (options.evaluator
        ? {
            kind: "custom-evaluator",
            label: "Custom evaluator port",
            note: "Evaluated with a caller-supplied evaluator port.",
          }
        : {
            kind: "offline-calibration-projection",
            label: "Offline calibration-projection surrogate KLD",
            note: "Surrogate KL-divergence over sampled weights and deterministic calibration projections (no model forward pass).",
          }),
    calibrationSet: options.calibrationSet,
    targetBpw: options.targetBpw,
    stepCap: options.stepCap,
    stepsExecuted: search.stepsExecuted,
    acceptedSteps: search.acceptedSteps,
    baseline: {
      kld: search.baseline.kld,
      maxPositionKld: search.baseline.maxPositionKld,
      top1Agreement: search.baseline.top1Agreement,
      positions: search.baseline.positions,
      averageBpw: search.baseline.averageBpw,
    },
    best: {
      kld: search.best.kld,
      maxPositionKld: search.best.maxPositionKld,
      top1Agreement: search.best.top1Agreement,
      positions: search.best.positions,
      averageBpw: search.best.averageBpw,
      kldImprovement: search.best.kldImprovement,
      kldReductionPct: search.best.kldReductionPct,
    },
    beatUniformBaseline: search.beatUniformBaseline,
    integrity: finalCheck,
    recipe: search.best.recipe,
    history: search.history,
  };

  const receiptHash = computeWspKldReceiptHash(unsigned);
  let receipt: WspKldReceipt = { ...unsigned, receiptHash };
  let receiptPath: string | undefined;

  if (options.workspacePath) {
    if (!isAbsolute(options.workspacePath)) throw new WspKldError("Workspace path must be an absolute path.");
    const { privateKey, publicKeyDer } = await loadOrCreateWorkspaceKey(options.workspacePath);
    const sig = sign(null, Buffer.from(receiptHash, "hex"), privateKey);
    const keyId = createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 16);
    receipt = {
      ...unsigned,
      receiptHash,
      signature: {
        algorithm: "ed25519",
        publicKey: Buffer.from(publicKeyDer).toString("base64"),
        value: sig.toString("base64"),
        keyId,
      },
    };
    const receiptsDir = join(options.workspacePath, ".orvlet", "weight-space", "receipts");
    await mkdir(receiptsDir, { recursive: true, mode: 0o700 });
    receiptPath = join(receiptsDir, `${archiveStamp(now)}-quantize-kld.json`);
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  }

  log.info(
    `Completed WSP-KLD search (${search.stepsExecuted}/${options.stepCap} steps, ${search.acceptedSteps} accepted, KLD ${search.baseline.kld.toFixed(6)} -> ${search.best.kld.toFixed(6)})`,
  );
  return { receipt, ...(receiptPath ? { receiptPath } : {}) };
}

export async function verifyWspKldReceipt(receiptPath: string): Promise<WeightReceiptVerification> {
  if (!isAbsolute(receiptPath)) return { ok: false, error: "The receipt path must be an absolute path." };
  let receipt: WspKldReceipt;
  try {
    receipt = JSON.parse(await readFile(receiptPath, "utf8")) as WspKldReceipt;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The receipt could not be read." };
  }
  if (receipt.version !== 1 || receipt.kind !== "wsp-kld-quantization" || typeof receipt.receiptHash !== "string") {
    return { ok: false, error: "This file is not a valid WSP-KLD quantization receipt." };
  }
  const { receiptHash: storedHash, signature, ...unsigned } = receipt;
  const expected = computeWspKldReceiptHash(unsigned);
  if (expected !== storedHash) {
    return { ok: false, ...(signature ? { keyId: signature.keyId } : {}), error: "The receipt content does not match its SHA-256 hash." };
  }
  if (!signature) return { ok: true, receiptHash: storedHash };
  try {
    const publicKey = createPublicKey({ key: Buffer.from(signature.publicKey, "base64"), format: "der", type: "spki" });
    const valid = verify(null, Buffer.from(storedHash, "hex"), publicKey, Buffer.from(signature.value, "base64"));
    return valid
      ? { ok: true, keyId: signature.keyId, receiptHash: storedHash }
      : { ok: false, keyId: signature.keyId, error: "The Ed25519 signature does not match the receipt." };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The receipt signature could not be verified." };
  }
}
