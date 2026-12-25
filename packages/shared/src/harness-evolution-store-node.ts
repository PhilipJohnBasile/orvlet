// Persistence for harness evolution runs (row 1596,
// specs/predictive-router-and-harness-rows1594-1596.md, "Live evolution consumer"): the
// filesystem half of the pure receipt schema, following the qualification-receipt owner
// pattern (`qualification-receipt-node.ts`). One content-hashed JSON receipt per run lives
// under Orvlet's data root; loading is fail-closed (schema, content hash and size bound are
// verified, a tampered file contributes nothing, listing never throws). The file-backed
// artifact store here is what the existing apply/rollback execution writes through.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { HarnessArtifactStore } from "./harness-evolution.js";
import {
  canonicalHarnessEvolutionReceiptJson,
  harnessEvolutionReceiptSchema,
  type HarnessEvolutionReceipt,
  type HarnessEvolutionReceiptWithoutHash,
} from "./harness-evolution-receipt.js";

const MAX_RECEIPT_FILES = 128;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;

/** `{ORVLET_DATA_BASE_DIR or home}/.orvlet/harness-evolution`: where run receipts live. */
export function defaultHarnessEvolutionDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet", "harness-evolution");
}

/** File name for one run's receipt inside the evolution directory. */
export function harnessEvolutionReceiptFileName(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^\.+|-+$/gu, "");
  return `harness-evolution-row1596-${safe || "run"}.json`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The complete receipt with its content hash computed over the canonical body. */
export function withHarnessEvolutionContentHash(
  body: HarnessEvolutionReceiptWithoutHash,
): HarnessEvolutionReceipt {
  return {
    ...body,
    contentHash: `sha256:${sha256Hex(canonicalHarnessEvolutionReceiptJson(body))}`,
  };
}

/**
 * Writes one run receipt and returns its path. The body is validated through the receipt
 * schema before writing, so an unpersistable run fails here rather than on a later load.
 */
export async function saveHarnessEvolutionReceipt(input: {
  dir: string;
  body: HarnessEvolutionReceiptWithoutHash;
}): Promise<{ path: string; receipt: HarnessEvolutionReceipt }> {
  const receipt = harnessEvolutionReceiptSchema.parse(withHarnessEvolutionContentHash(input.body));
  await mkdir(input.dir, { recursive: true });
  const path = join(input.dir, harnessEvolutionReceiptFileName(receipt.runId));
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return { path, receipt };
}

/** One receipt file, verified; null when it fails any check. Never throws. */
async function loadReceiptFile(path: string): Promise<HarnessEvolutionReceipt | null> {
  try {
    if ((await stat(path)).size > MAX_RECEIPT_BYTES) return null;
    const parsed = harnessEvolutionReceiptSchema.safeParse(
      JSON.parse(await readFile(path, "utf8")),
    );
    if (!parsed.success) return null;
    const recomputed = `sha256:${sha256Hex(canonicalHarnessEvolutionReceiptJson(parsed.data))}`;
    return recomputed === parsed.data.contentHash ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Loads one receipt by path; throws a named error when it is missing or fails verification. */
export async function loadHarnessEvolutionReceipt(path: string): Promise<HarnessEvolutionReceipt> {
  const receipt = await loadReceiptFile(path);
  if (!receipt) {
    throw new Error(`Harness evolution receipt is missing or failed verification: ${path}.`);
  }
  return receipt;
}

/**
 * The persisted round history: every verified receipt in the directory, oldest file name
 * first. An absent directory and every invalid or tampered file contribute nothing.
 */
export async function listHarnessEvolutionReceipts(
  dir: string,
): Promise<HarnessEvolutionReceipt[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const receipts: HarnessEvolutionReceipt[] = [];
  for (const name of names.slice(0, MAX_RECEIPT_FILES)) {
    const receipt = await loadReceiptFile(join(dir, name));
    if (receipt) receipts.push(receipt);
  }
  return receipts;
}

/**
 * File-backed artifact store for apply/rollback. The path must be a plain file inside an
 * existing or creatable directory; reads of a missing file fail loudly so a rollback can
 * never silently invent prior text.
 */
export function fileHarnessArtifactStore(path: string): HarnessArtifactStore & { path: string } {
  if (!basename(path)) throw new Error("Harness artifact path must name a file.");
  return {
    path,
    async read(): Promise<string> {
      return readFile(path, "utf8");
    },
    async write(text: string): Promise<void> {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, text, "utf8");
    },
  };
}

/** File name of the active-harness pointer inside the evolution directory. */
export const ACTIVE_HARNESS_FILE_NAME = "active-harness.json";
/** The promoted harness text an agent runtime injects is capped at this many bytes. */
export const ACTIVE_HARNESS_MAX_BYTES = 32 * 1024;

/**
 * What a promotion leaves for agent runtimes: which artifact file holds the promoted harness and
 * the SHA-256 of the exact text that was promoted. A runtime uses the artifact only while the file
 * still hashes to `appliedSha256`, so a rollback, a hand edit or a later write disables it.
 */
export interface ActiveHarnessPointer {
  schemaVersion: 1;
  kind: "active-harness";
  runId: string;
  candidateId: string;
  artifactPath: string;
  applyReceiptPath: string;
  decisionContentHash: string;
  appliedSha256: string;
  promotedAt: string;
}

export interface ActiveHarness {
  pointer: ActiveHarnessPointer;
  text: string;
}

/** Writes the active-harness pointer atomically after a promotion. */
export async function writeActiveHarnessPointer(dir: string, pointer: ActiveHarnessPointer): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, ACTIVE_HARNESS_FILE_NAME);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(pointer, null, 2)}\n`, "utf8");
  await rename(temp, path);
  return path;
}

/** Removes the pointer when it names `applyReceiptPath` (or always when none is given). */
export async function clearActiveHarnessPointer(dir: string, applyReceiptPath?: string): Promise<boolean> {
  const path = join(dir, ACTIVE_HARNESS_FILE_NAME);
  if (applyReceiptPath !== undefined) {
    const current = await readActiveHarnessPointer(dir);
    if (!current || current.applyReceiptPath !== applyReceiptPath) return false;
  }
  try {
    await rm(path);
    return true;
  } catch {
    return false;
  }
}

async function readActiveHarnessPointer(dir: string): Promise<ActiveHarnessPointer | null> {
  try {
    const path = join(dir, ACTIVE_HARNESS_FILE_NAME);
    if ((await stat(path)).size > 64 * 1024) return null;
    const raw = JSON.parse(await readFile(path, "utf8")) as Partial<ActiveHarnessPointer>;
    if (raw?.schemaVersion !== 1 || raw.kind !== "active-harness") return null;
    for (const key of ["runId", "candidateId", "artifactPath", "applyReceiptPath", "decisionContentHash", "appliedSha256", "promotedAt"] as const) {
      if (typeof raw[key] !== "string" || !raw[key]) return null;
    }
    if (!/^[0-9a-f]{64}$/u.test(raw.appliedSha256!)) return null;
    return raw as ActiveHarnessPointer;
  } catch {
    return null;
  }
}

/**
 * The promoted harness an agent runtime should use, or null. Fail-closed and never throws: a
 * missing or malformed pointer, a missing or oversized artifact, or an artifact whose SHA-256 no
 * longer matches the promoted text all mean "no promoted harness".
 */
export async function loadActiveHarness(dir: string): Promise<ActiveHarness | null> {
  const pointer = await readActiveHarnessPointer(dir);
  if (!pointer) return null;
  try {
    const info = await stat(pointer.artifactPath);
    if (!info.isFile() || info.size > ACTIVE_HARNESS_MAX_BYTES) return null;
    const text = await readFile(pointer.artifactPath, "utf8");
    if (sha256Hex(text) !== pointer.appliedSha256) return null;
    return { pointer, text };
  } catch {
    return null;
  }
}
