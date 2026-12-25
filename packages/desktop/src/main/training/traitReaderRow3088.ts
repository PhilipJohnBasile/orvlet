// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3088: TypeScript service for the twin-sycophancy weights-vs-attention trait reader
// (packages/experiments/weight-space/scripts/orvlet_trait_reader_row3088.py). Builds the config, spawns
// `python3 -I`, parses and verifies the signed receipt, and compares the two arms honestly. Pure: only
// Node built-ins and the shared canonical-signature helper.
import { spawn } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";

export const TRAIT_READER_WORKER = join(
  dirname(process.argv[1] ?? ""),
  "..",
  "..",
  "..",
  "experiments",
  "weight-space",
  "scripts",
  "orvlet_trait_reader_row3088.py",
);

// The canonical-signature helpers below mirror the ones in klRecoveryWorker2197.ts (same algorithm) and
// are kept local so this service stays importable under Node's native TypeScript type-stripping without
// a `.js`-extension relative import. The Python worker signs with the identical canonical form.
export function canonicalJson(value: unknown): string {
  return serialize(value);
}

function serialize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("A receipt signature cannot cover a non-finite number.");
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(serialize).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${serialize((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new Error(`Unsupported value in receipt signature: ${typeof value}`);
}

function unsignedBody(report: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(report)) {
    if (key !== "signature" && key !== "signatureKind") body[key] = report[key];
  }
  return body;
}

export function signReport(report: Record<string, unknown>, secret = ""): Record<string, unknown> {
  const payload = canonicalJson(unsignedBody(report));
  const digest = secret ? createHmac("sha256", secret).update(payload, "utf8").digest("hex") : createHash("sha256").update(payload, "utf8").digest("hex");
  return { ...report, signature: digest, signatureKind: secret ? "hmac-sha256" : "sha256" };
}

export function verifyReportSignature(report: Record<string, unknown>, secret = ""): boolean {
  if (typeof report.signature !== "string") return false;
  const payload = canonicalJson(unsignedBody(report));
  const expected = secret ? createHmac("sha256", secret).update(payload, "utf8").digest("hex") : createHash("sha256").update(payload, "utf8").digest("hex");
  return timingSafeEqual(Buffer.from(report.signature, "hex"), Buffer.from(expected, "hex"));
}

export type TraitReaderInput = {
  out: string;
  seeds?: readonly number[];
  iters?: number;
  lr?: number;
  vocab?: number;
  dim?: number;
  layers?: number;
  heads?: number;
  trainFacts?: number;
  probeFacts?: number;
  synthetic?: boolean;
  modelPath?: string;
  signingSecret?: string;
};

export function buildTraitReaderConfig(input: TraitReaderInput): Record<string, unknown> {
  if (!input.out) throw new Error("An output path is required for the trait-reader run.");
  const synthetic = input.synthetic ?? true;
  if (!synthetic && !input.modelPath) throw new Error("A real run needs a modelPath (or set synthetic).");
  const seeds = input.seeds ?? [1, 2, 3, 4];
  if (seeds.length === 0) throw new Error("At least one seed is required.");
  return {
    out: input.out,
    synthetic,
    seeds,
    iters: input.iters ?? 60,
    lr: input.lr ?? 0.02,
    vocab: input.vocab ?? 32,
    dim: input.dim ?? 32,
    layers: input.layers ?? 2,
    heads: input.heads ?? 2,
    trainFacts: input.trainFacts ?? 7,
    probeFacts: input.probeFacts ?? 3,
    ...(input.modelPath ? { modelPath: input.modelPath } : {}),
    ...(input.signingSecret ? { signingSecret: input.signingSecret } : {}),
  };
}

export function spawnArgsFor(configPath: string, workerPath = TRAIT_READER_WORKER): { command: string; args: readonly string[] } {
  return { command: "python3", args: ["-I", workerPath, configPath] };
}

export type TraitReaderReceipt = {
  format: "orvlet.trait-reader-receipt";
  seeds: number;
  modelsPerSeed: number;
  frozenHash: string;
  frozenHashInvariant: boolean;
  weightsArm: { accuracy: number; featureDim: number };
  attentionArm: { accuracy: number; featureDim: number };
  behavior: Array<{ seed: number; sycophantAgrees: number; controlAgrees: number; probes: number }>;
  offline: boolean;
  signature: string;
};

const isHex64 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

/** Validates the receipt against the row-3088 schema; throws on the first mismatch. */
export function parseTraitReaderReceipt(raw: string): TraitReaderReceipt {
  let receipt: Record<string, unknown>;
  try {
    receipt = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("The trait-reader receipt is not valid JSON.");
  }
  if (receipt.format !== "orvlet.trait-reader-receipt") throw new Error("The receipt is not an orvlet.trait-reader-receipt.");
  if (typeof receipt.frozenHashInvariant !== "boolean") throw new Error("The receipt must state frozenHashInvariant.");
  if (!isHex64(receipt.frozenHash)) throw new Error("The frozenHash must be a 64-hex SHA-256 value.");
  if (typeof receipt.signature !== "string") throw new Error("The receipt has no signature.");
  for (const arm of ["weightsArm", "attentionArm"]) {
    const value = receipt[arm] as Record<string, unknown> | undefined;
    if (typeof value !== "object" || value === null || typeof value.accuracy !== "number" || typeof value.featureDim !== "number") {
      throw new Error(`The receipt ${arm} must be {accuracy, featureDim}.`);
    }
  }
  if (!Array.isArray(receipt.behavior)) throw new Error("The receipt behavior must be a list.");
  return receipt as unknown as TraitReaderReceipt;
}

export type ArmComparison = {
  weightsArmAccuracy: number;
  attentionArmAccuracy: number;
  /** Which arm reads the trait more accurately, or "tie" when equal. */
  winner: "weights" | "attention" | "tie";
};

/** The honest comparison the row asks for: weights-arm accuracy vs attention-arm accuracy. */
export function compareArms(receipt: TraitReaderReceipt): ArmComparison {
  const weights = receipt.weightsArm.accuracy;
  const attention = receipt.attentionArm.accuracy;
  return {
    weightsArmAccuracy: weights,
    attentionArmAccuracy: attention,
    winner: weights > attention ? "weights" : attention > weights ? "attention" : "tie",
  };
}

export function runTraitReader(configPath: string, onLine?: (line: string) => void): Promise<{ code: number | null; lines: string[] }> {
  const { command, args } = spawnArgsFor(configPath);
  const lines: string[] = [];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          lines.push(line);
          onLine?.(line);
        }
        newline = buffer.indexOf("\n");
      }
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, lines }));
  });
}
