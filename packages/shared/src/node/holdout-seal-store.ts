// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Durable atomic O_CREAT | O_EXCL + fsync holdout certification seal persistence (row #3425;
// FM #69 / score-ONCE n=60 McNemar certification). Prevents overwriting or silently
// re-scoring a certified holdout across process restarts.

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { computeExactMcNemarPValue } from "../cli-and-ops/proof-integrity-validator.js";
import type { EvalArmQuarantineClass } from "../eval-isolation-gates.js";

export const HOLDOUT_SEAL_SCHEMA_VERSION = 1 as const;
export const REQUIRED_CERTIFICATION_HOLDOUT_N = 60 as const;

export class HoldoutAlreadySealedError extends Error {
  readonly sealPath: string;
  constructor(sealPath: string) {
    super(`Holdout certification is already sealed at ${sealPath}; sealed holdouts are score-once and cannot be overwritten.`);
    this.name = "HoldoutAlreadySealedError";
    this.sealPath = sealPath;
  }
}

export interface HoldoutSealInput {
  readonly benchmarkId: string;
  readonly holdoutManifestSha256: string;
  readonly candidateId: string;
  readonly baselineId: string;
  readonly totalCases: number;
  readonly candidateWins: number;
  readonly baselineWins: number;
  readonly bothPass: number;
  readonly bothFail: number;
  readonly repoOverlapCount: number;
  readonly quarantine?: EvalArmQuarantineClass;
  readonly sealedAtIso?: string;
}

export interface PersistedHoldoutSeal extends HoldoutSealInput {
  readonly schemaVersion: typeof HOLDOUT_SEAL_SCHEMA_VERSION;
  readonly locked: true;
  readonly sealedAtIso: string;
  readonly exactMcNemarPValue: number;
  readonly sealSha256: string;
}

const HEX64_RE = /^[a-f0-9]{64}$/u;

function canonicalSealPayload(seal: Omit<PersistedHoldoutSeal, "sealSha256">): string {
  return JSON.stringify({
    schemaVersion: seal.schemaVersion,
    locked: seal.locked,
    benchmarkId: seal.benchmarkId,
    holdoutManifestSha256: seal.holdoutManifestSha256,
    candidateId: seal.candidateId,
    baselineId: seal.baselineId,
    totalCases: seal.totalCases,
    candidateWins: seal.candidateWins,
    baselineWins: seal.baselineWins,
    bothPass: seal.bothPass,
    bothFail: seal.bothFail,
    repoOverlapCount: seal.repoOverlapCount,
    ...(seal.quarantine !== undefined ? { quarantine: seal.quarantine } : {}),
    sealedAtIso: seal.sealedAtIso,
    exactMcNemarPValue: seal.exactMcNemarPValue,
  });
}

function validateSealInput(input: HoldoutSealInput): void {
  if (!input.benchmarkId.trim()) throw new Error("benchmarkId must be non-empty.");
  if (!HEX64_RE.test(input.holdoutManifestSha256)) {
    throw new Error("holdoutManifestSha256 must be a lowercase 64-hex SHA-256 digest.");
  }
  if (!input.candidateId.trim() || !input.baselineId.trim()) {
    throw new Error("candidateId and baselineId must be non-empty.");
  }
  if (!Number.isInteger(input.totalCases) || input.totalCases !== REQUIRED_CERTIFICATION_HOLDOUT_N) {
    throw new Error(`Score-once certification holdout requires totalCases === ${REQUIRED_CERTIFICATION_HOLDOUT_N} (got ${input.totalCases}).`);
  }
  if (input.repoOverlapCount !== 0) {
    throw new Error(`Certification holdout requires repoOverlapCount === 0 (got ${input.repoOverlapCount}).`);
  }
  if (
    input.quarantine !== undefined &&
    input.quarantine !== "local_open" &&
    input.quarantine !== "internal_eval_only"
  ) {
    throw new Error(`Invalid holdout seal quarantine classification: ${String(input.quarantine)}.`);
  }
  for (const [label, val] of [
    ["candidateWins", input.candidateWins],
    ["baselineWins", input.baselineWins],
    ["bothPass", input.bothPass],
    ["bothFail", input.bothFail],
  ] as const) {
    if (!Number.isInteger(val) || val < 0) {
      throw new Error(`${label} must be a non-negative integer.`);
    }
  }
  const sum = input.candidateWins + input.baselineWins + input.bothPass + input.bothFail;
  if (sum !== input.totalCases) {
    throw new Error(`2x2 McNemar contingency counts (${sum}) must equal totalCases (${input.totalCases}).`);
  }
}

/**
 * Atomically persists a score-once n=60 McNemar holdout seal using `O_CREAT | O_EXCL` with
 * read-only mode `0o444`, file `fsync`, and parent-directory `fsync`. Fails closed with
 * `HoldoutAlreadySealedError` if the seal file already exists.
 */
export async function persistImmutableHoldoutSeal(
  sealPath: string,
  input: HoldoutSealInput,
): Promise<PersistedHoldoutSeal> {
  validateSealInput(input);
  const absPath = resolve(sealPath);
  const parentDir = dirname(absPath);
  await mkdir(parentDir, { recursive: true });

  const exactMcNemarPValue = computeExactMcNemarPValue(input.candidateWins, input.baselineWins);
  const bodyWithoutDigest: Omit<PersistedHoldoutSeal, "sealSha256"> = {
    schemaVersion: HOLDOUT_SEAL_SCHEMA_VERSION,
    locked: true,
    benchmarkId: input.benchmarkId.trim(),
    holdoutManifestSha256: input.holdoutManifestSha256,
    candidateId: input.candidateId.trim(),
    baselineId: input.baselineId.trim(),
    totalCases: input.totalCases,
    candidateWins: input.candidateWins,
    baselineWins: input.baselineWins,
    bothPass: input.bothPass,
    bothFail: input.bothFail,
    repoOverlapCount: input.repoOverlapCount,
    ...(input.quarantine !== undefined ? { quarantine: input.quarantine } : {}),
    sealedAtIso: input.sealedAtIso ?? new Date().toISOString(),
    exactMcNemarPValue,
  };
  const sealSha256 = createHash("sha256").update(canonicalSealPayload(bodyWithoutDigest)).digest("hex");
  const seal: PersistedHoldoutSeal = { ...bodyWithoutDigest, sealSha256 };

  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
  let handle;
  try {
    handle = await open(absPath, flags, 0o444);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new HoldoutAlreadySealedError(absPath);
    }
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify(seal, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  // Best-effort parent directory fsync for POSIX durability across power loss / restarts.
  try {
    const dirHandle = await open(parentDir, fsConstants.O_RDONLY);
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Some virtual filesystems do not support fsync on directories.
  }

  return seal;
}

export type HoldoutSealVerification =
  | { readonly ok: true; readonly seal: PersistedHoldoutSeal }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Reads and cryptographically verifies a persisted holdout seal against its embedded digest and exact McNemar p-value. */
export async function verifyImmutableHoldoutSeal(sealPath: string): Promise<HoldoutSealVerification> {
  const absPath = resolve(sealPath);
  let raw: string;
  try {
    raw = await readFile(absPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing_seal" : "unreadable_seal";
    return { ok: false, code, message: `Unable to read holdout seal at ${absPath}.` };
  }
  let parsed: Partial<PersistedHoldoutSeal>;
  try {
    parsed = JSON.parse(raw) as Partial<PersistedHoldoutSeal>;
  } catch {
    return { ok: false, code: "corrupt_seal_json", message: "Holdout seal JSON is malformed." };
  }
  if (parsed.schemaVersion !== HOLDOUT_SEAL_SCHEMA_VERSION || parsed.locked !== true) {
    return { ok: false, code: "invalid_seal_header", message: "Holdout seal must declare schemaVersion=1 and locked=true." };
  }
  try {
    validateSealInput(parsed as HoldoutSealInput);
  } catch (error) {
    return {
      ok: false,
      code: "invalid_seal_counts",
      message: error instanceof Error ? error.message : "Invalid seal fields.",
    };
  }
  const recomputedP = computeExactMcNemarPValue(parsed.candidateWins!, parsed.baselineWins!);
  if (typeof parsed.exactMcNemarPValue !== "number" || Math.abs(parsed.exactMcNemarPValue - recomputedP) > 1e-12) {
    return {
      ok: false,
      code: "mcnemar_pvalue_mismatch",
      message: `Holdout seal McNemar p-value mismatch (stored=${parsed.exactMcNemarPValue}, recomputed=${recomputedP}).`,
    };
  }
  const { sealSha256, ...rest } = parsed as PersistedHoldoutSeal;
  const expectedSha = createHash("sha256").update(canonicalSealPayload(rest)).digest("hex");
  if (sealSha256 !== expectedSha) {
    return {
      ok: false,
      code: "seal_digest_tampered",
      message: "Holdout seal SHA-256 digest does not match its payload.",
    };
  }
  return { ok: true, seal: parsed as PersistedHoldoutSeal };
}

export class CertificationLockBusyError extends Error {
  readonly lockPath: string;
  constructor(lockPath: string) {
    super(`Certification lock already held at ${lockPath}; concurrent certification is refused.`);
    this.name = "CertificationLockBusyError";
    this.lockPath = lockPath;
  }
}

export interface CertificationLockHandle {
  readonly lockPath: string;
  readonly ownerId: string;
  readonly pid: number;
  readonly acquiredAtIso: string;
  readonly benchmarkId?: string;
  /** Releases the lock only if the on-disk lock file still belongs to this ownerId. */
  release(): Promise<boolean>;
}

interface CertificationLockRecord {
  readonly schemaVersion: 1;
  readonly ownerId: string;
  readonly pid: number;
  readonly acquiredAtIso: string;
  readonly benchmarkId?: string;
}

/**
 * Acquires an atomic POSIX `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` certification lock (`0o600`).
 * Never clobbers an existing lock; concurrent contenders fail closed with `CertificationLockBusyError`.
 */
export async function acquireCertificationLock(
  lockPath: string,
  options: { readonly benchmarkId?: string; readonly ownerId?: string; readonly acquiredAtIso?: string } = {},
): Promise<CertificationLockHandle> {
  const absPath = resolve(lockPath);
  const parentDir = dirname(absPath);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const ownerId = options.ownerId?.trim() || randomUUID();
  const acquiredAtIso = options.acquiredAtIso ?? new Date().toISOString();
  const benchmarkId = options.benchmarkId?.trim() || undefined;
  const record: CertificationLockRecord = {
    schemaVersion: 1,
    ownerId,
    pid: process.pid,
    acquiredAtIso,
    ...(benchmarkId ? { benchmarkId } : {}),
  };

  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(absPath, flags, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw new CertificationLockBusyError(absPath);
    }
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  let released = false;
  return {
    lockPath: absPath,
    ownerId,
    pid: record.pid,
    acquiredAtIso,
    ...(benchmarkId ? { benchmarkId } : {}),
    async release(): Promise<boolean> {
      if (released) return false;
      released = true;
      let raw: string;
      try {
        raw = await readFile(absPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
        throw error;
      }
      let diskRecord: Partial<CertificationLockRecord>;
      try {
        diskRecord = JSON.parse(raw) as Partial<CertificationLockRecord>;
      } catch {
        return false;
      }
      if (diskRecord.ownerId !== ownerId) return false;
      try {
        await unlink(absPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
        throw error;
      }
    },
  };
}

/** Runs `work` under an atomic `O_EXCL` certification lock, always releasing it on completion or failure. */
export async function withCertificationLock<T>(
  lockPath: string,
  work: (lock: CertificationLockHandle) => Promise<T>,
  options: { readonly benchmarkId?: string; readonly ownerId?: string } = {},
): Promise<T> {
  const lock = await acquireCertificationLock(lockPath, options);
  try {
    return await work(lock);
  } finally {
    await lock.release();
  }
}
