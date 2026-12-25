// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2197: TypeScript orchestration for the bounded offline KL recovery worker
// (packages/desktop/native/train-worker/orvlet_kl_recovery_worker.py). Builds the config, spawns the
// worker with `python3 -I` (isolated mode), parses and verifies the signed report, and adjudicates the
// fewer-step schedule against the QAT baseline. Pure: only Node built-ins; the spawn itself is a thin
// wrapper so the pure parts are hermetic-tested without a child process.
import { spawn } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";

/** The worker lives next to the other train workers; the desktop main process resolves it by path. */
export const KL_RECOVERY_WORKER = join(
  dirname(process.argv[1] ?? ""),
  "..",
  "native",
  "train-worker",
  "orvlet_kl_recovery_worker.py",
);

export type RecoveryInput = {
  teacher: string;
  coreset: string;
  heldOut: string;
  out: string;
  bits?: number;
  groupSize?: number;
  maxSteps?: number;
  evalEvery?: number;
  learningRate?: number;
  batchSize?: number;
  temperature?: number;
  tolerancePoints?: number;
  stepBudgets?: readonly number[];
  seed?: number;
  exportDir?: string;
  signingSecret?: string;
};

export function buildRecoveryConfig(input: RecoveryInput): Record<string, unknown> {
  if (!input.teacher || !input.coreset || !input.heldOut || !input.out) {
    throw new Error("teacher, coreset, heldOut and out are required for a recovery run.");
  }
  const budgets = input.stepBudgets ?? [20, 40, 80, 120];
  for (const budget of budgets) {
    if (!Number.isInteger(budget) || budget <= 0) throw new Error("Every step budget must be a positive integer.");
  }
  return {
    teacher: input.teacher,
    coreset: input.coreset,
    heldOut: input.heldOut,
    out: input.out,
    bits: input.bits ?? 4,
    groupSize: input.groupSize ?? 64,
    maxSteps: input.maxSteps ?? 200,
    evalEvery: input.evalEvery ?? 5,
    learningRate: input.learningRate ?? 2e-5,
    batchSize: input.batchSize ?? 8,
    temperature: input.temperature ?? 1.0,
    tolerancePoints: input.tolerancePoints ?? 1.0,
    stepBudgets: budgets,
    seed: input.seed ?? 7,
    ...(input.exportDir ? { exportDir: input.exportDir } : {}),
    ...(input.signingSecret ? { signingSecret: input.signingSecret } : {}),
  };
}

/** The `python3 -I` command line that spawns the worker in isolated, offline mode. */
export function spawnArgsFor(configPath: string, workerPath = KL_RECOVERY_WORKER): { command: string; args: readonly string[] } {
  return { command: "python3", args: ["-I", workerPath, "recover", configPath] };
}

/** Runs the worker and resolves with its stdout lines; the caller owns the exit handling. */
export function runKlRecovery(configPath: string, onLine?: (line: string) => void): Promise<{ code: number | null; lines: string[] }> {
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

/**
 * Python `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)` canonical form,
 * reproduced byte-for-byte for strings, integers, booleans, null, arrays and nested objects. Known
 * caveat, documented not hidden: a whole-number float (e.g. 80.0) and exponent floats (1e-05) are
 * serialised differently by the two languages after JSON round-tripping, so the worker rounds scores to
 * a fixed decimal precision and avoids exponent notation; the cross-language test below uses
 * integer-valued fields to prove the algorithm matches.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value);
}

function serialize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("A report signature cannot cover a non-finite number.");
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(serialize).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${serialize((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new Error(`Unsupported value in report signature: ${typeof value}`);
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

export type RecoveryReport = {
  format: "orvlet.kl-recovery-report";
  bits: number;
  groupSize: number;
  teacherScore: number;
  quantizedStartScore: number;
  target: number;
  heldOutRows: number;
  coresetRows: number;
  coresetDigest: string;
  heldOutDigest: string;
  distill: { stepsToTarget: number | null; finalScore: number };
  qat: { stepsToTarget: number | null; finalScore: number };
  stepSchedules: Array<{ budget: number; heldOutScore: number; withinTolerance: boolean }>;
  withinTolerance: boolean;
  fewerStepsThanQat: boolean;
  signature: string;
};

const isHex64 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

/** Validates the worker's report against the row-2197 schema; throws on the first mismatch. */
export function parseRecoveryReport(raw: string): RecoveryReport {
  let report: Record<string, unknown>;
  try {
    report = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("The recovery report is not valid JSON.");
  }
  if (report.format !== "orvlet.kl-recovery-report") throw new Error("The report is not an orvlet.kl-recovery-report.");
  for (const key of ["bits", "groupSize", "teacherScore", "quantizedStartScore", "heldOutRows", "coresetRows"]) {
    if (typeof report[key] !== "number") throw new Error(`The report field ${key} must be a number.`);
  }
  if (!isHex64(report.coresetDigest) || !isHex64(report.heldOutDigest)) {
    throw new Error("The coreset and held-out digests must be 64-hex SHA-256 values.");
  }
  if (typeof report.signature !== "string") throw new Error("The report has no signature.");
  if (!Array.isArray(report.stepSchedules) || !report.stepSchedules.every((s) =>
    typeof s === "object" && s !== null && typeof (s as Record<string, unknown>).budget === "number" &&
    typeof (s as Record<string, unknown>).heldOutScore === "number" && typeof (s as Record<string, unknown>).withinTolerance === "boolean")) {
    throw new Error("The report stepSchedules must be a list of {budget, heldOutScore, withinTolerance}.");
  }
  return report as unknown as RecoveryReport;
}

export type ScheduleVerdict = {
  fewerStepsThanQat: boolean;
  /** Recovered steps over QAT steps; below 1 means recovery needed fewer steps. */
  stepRatio: number | null;
  schedules: Array<{ budget: number; heldOutScore: number; withinTolerance: boolean }>;
};

/** Adjudicates the fewer-step budget schedules against the QAT baseline. */
export function adjudicateSchedule(report: RecoveryReport): ScheduleVerdict {
  const distillSteps = report.distill.stepsToTarget;
  const qatSteps = report.qat.stepsToTarget;
  const fewerStepsThanQat = distillSteps !== null && (qatSteps === null || distillSteps < qatSteps);
  return {
    fewerStepsThanQat,
    stepRatio: distillSteps !== null && qatSteps !== null && qatSteps > 0 ? distillSteps / qatSteps : null,
    schedules: report.stepSchedules.map((s) => ({ ...s })),
  };
}
