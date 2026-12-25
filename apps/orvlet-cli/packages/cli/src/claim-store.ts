// Files of `orvlet claim` (specs/benchmark-claims.md): `<project>/.orvlet/claims/<id>/`. Frozen files
// are created exclusively and read-only; `evidence.json` is append-only and replaced atomically.
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  BENCHMARK_CLAIM_ID_PATTERN,
  benchmarkClaimEvidenceSchema,
  benchmarkClaimRuleSchema,
  benchmarkClaimVerdictRecordSchema,
  canonicalJson,
  type BenchmarkClaimEvidence,
  type BenchmarkClaimVerdictRecord,
} from "@orvlet/shared/benchmark-claims";
import type { BenchmarkClaimEvaluationInput, BenchmarkClaimFile, BenchmarkClaimRecordFile } from "@orvlet/shared/benchmark-claim-verdict";
import { orvletEngineBenchmarkReceiptSchema } from "@orvlet/shared/orvlet-engine-runtime";

export class ClaimStoreError extends Error {}

export interface ClaimPaths {
  readonly directory: string;
  readonly registration: string;
  readonly lock: string;
  readonly evidence: string;
  readonly receipts: string;
  readonly verdicts: string;
}

const SHA256_FILE = /^([0-9a-f]{64})\.json$/u;
const VERDICT_FILE = /^(\d+)-([0-9a-f]{64})\.json$/u;

export function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function claimPaths(cwd: string, claimId: string): ClaimPaths {
  if (!BENCHMARK_CLAIM_ID_PATTERN.test(claimId)) throw new ClaimStoreError(`Not a claim id: ${JSON.stringify(claimId)}.`);
  const directory = join(cwd, ".orvlet", "claims", claimId);
  return {
    directory,
    registration: join(directory, "registration.json"),
    lock: join(directory, "registration.lock.json"),
    evidence: join(directory, "evidence.json"),
    receipts: join(directory, "receipts"),
    verdicts: join(directory, "verdicts"),
  };
}

function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function readOptional(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function listOptional(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Creates a file that must not exist yet and makes it read-only. */
async function writeFrozen(path: string, text: string): Promise<void> {
  await writeFile(path, text, { flag: "wx", mode: 0o444 });
  await chmod(path, 0o444);
}

/** Freezes a rule: stamps `registeredAt`, writes canonical JSON and records its hash in the lock. */
export async function registerClaim(cwd: string, ruleText: string, now: Date): Promise<{ paths: ClaimPaths; sha256: string; registeredAt: string }> {
  let json: unknown;
  try {
    json = JSON.parse(ruleText);
  } catch {
    throw new ClaimStoreError("The rule file is not JSON.");
  }
  const rule = benchmarkClaimRuleSchema.safeParse(json);
  if (!rule.success) throw new ClaimStoreError(`The rule is not valid: ${rule.error.issues.map((issue) => `${issue.path.join(".") || "rule"}: ${issue.message}`).join("; ")}.`);
  const paths = claimPaths(cwd, rule.data.claimId);
  await mkdir(join(cwd, ".orvlet", "claims"), { recursive: true });
  try {
    await mkdir(paths.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ClaimStoreError(`Claim ${rule.data.claimId} is already registered; a frozen rule is never replaced.`);
    throw error;
  }
  const registeredAt = now.toISOString();
  const text = canonicalJson({ ...rule.data, registeredAt });
  const hash = sha256(text);
  await writeFrozen(paths.registration, text);
  await writeFrozen(paths.lock, canonicalJson({ registrationSha256: hash, recordedAt: registeredAt }));
  await atomicWritePrivateTextFile(paths.evidence, canonicalJson({ receipts: [] }));
  return { paths, sha256: hash, registeredAt };
}

async function readEvidence(paths: ClaimPaths): Promise<BenchmarkClaimEvidence> {
  const bytes = await readOptional(paths.evidence);
  if (!bytes) throw new ClaimStoreError("The claim has no evidence list; is it registered?");
  const parsed = benchmarkClaimEvidenceSchema.safeParse(parseJsonOrUndefined(bytes.toString("utf8")));
  if (!parsed.success) throw new ClaimStoreError("The evidence list is invalid; it is not changed.");
  return parsed.data;
}

/** Copies a raw receipt byte for byte under its hash and appends it to the evidence list. */
export async function addClaimReceipt(
  paths: ClaimPaths,
  receiptPath: string,
  role: { kind: "claim" } | { kind: "control"; controlId: string },
  now: Date,
): Promise<string> {
  const bytes = await readFile(receiptPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ClaimStoreError(`${receiptPath} is not JSON.`);
  }
  if (!orvletEngineBenchmarkReceiptSchema.safeParse(parsed).success) throw new ClaimStoreError(`${receiptPath} is not an Orvlet Engine benchmark receipt.`);
  const hash = sha256(bytes);
  return await withFileLock(paths.evidence, async () => {
    const evidence = await readEvidence(paths);
    if (evidence.receipts.some((entry) => entry.sha256 === hash)) throw new ClaimStoreError(`Receipt ${hash} is already in the evidence list.`);
    await mkdir(paths.receipts, { recursive: true });
    const target = join(paths.receipts, `${hash}.json`);
    const existing = await readOptional(target);
    if (existing === null) {
      await writeFile(target, bytes, { flag: "wx", mode: 0o444 });
      await chmod(target, 0o444);
    } else if (sha256(existing) !== hash) throw new ClaimStoreError(`receipts/${hash}.json exists with different bytes; it is not replaced.`);
    const entry = { sha256: hash, role: role.kind, ...(role.kind === "control" ? { controlId: role.controlId } : {}), addedAt: now.toISOString() };
    await atomicWritePrivateTextFile(paths.evidence, canonicalJson({ ...evidence, receipts: [...evidence.receipts, entry] }));
    return hash;
  });
}

async function readHashed(path: string): Promise<BenchmarkClaimFile | null> {
  const bytes = await readOptional(path);
  return bytes ? { text: bytes.toString("utf8"), sha256: sha256(bytes) } : null;
}

/** Everything the replay reads, re-read from disk each time. */
export async function readClaimEvaluationInput(paths: ClaimPaths, now: Date): Promise<BenchmarkClaimEvaluationInput> {
  const receipts = new Map<string, BenchmarkClaimFile>();
  for (const name of await listOptional(paths.receipts)) {
    const match = SHA256_FILE.exec(name);
    const file = match ? await readHashed(join(paths.receipts, name)) : null;
    if (match && file) receipts.set(match[1]!, file);
  }
  const { records, problems } = await readClaimRecords(paths);
  return {
    recordedVerdicts: records.map((file) => ({ name: `verdict ${file.nameSha256}`, receiptSha256: file.record.receiptSha256 })),
    recordProblems: problems,
    registration: await readHashed(paths.registration),
    lockText: (await readOptional(paths.lock))?.toString("utf8") ?? null,
    evidenceText: (await readOptional(paths.evidence))?.toString("utf8") ?? null,
    receipts,
    now,
  };
}

/** Recorded verdicts in order. A file that is not a verdict record is reported, never skipped silently. */
export async function readClaimRecords(paths: ClaimPaths): Promise<{ records: BenchmarkClaimRecordFile[]; problems: string[] }> {
  const records: (BenchmarkClaimRecordFile & { order: number })[] = [];
  const problems: string[] = [];
  for (const name of await listOptional(paths.verdicts)) {
    const match = VERDICT_FILE.exec(name);
    const file = await readHashed(join(paths.verdicts, name));
    const parsed = file ? benchmarkClaimVerdictRecordSchema.safeParse(parseJsonOrUndefined(file.text)) : null;
    if (!match || !file || !parsed?.success) {
      problems.push(`verdicts/${name} is not a verdict record.`);
      continue;
    }
    records.push({ order: Number(match[1]), nameSha256: match[2]!, sha256: file.sha256, record: parsed.data });
  }
  records.sort((a, b) => a.order - b.order);
  return { records: records.map(({ order: _order, ...file }) => file), problems };
}

export async function writeClaimRecord(paths: ClaimPaths, record: BenchmarkClaimVerdictRecord, order: number): Promise<string> {
  const text = canonicalJson(record);
  const hash = sha256(text);
  await mkdir(paths.verdicts, { recursive: true });
  await writeFrozen(join(paths.verdicts, `${String(order).padStart(4, "0")}-${hash}.json`), text);
  return hash;
}
