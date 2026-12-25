// The calibration file of one model (specs/confidence-aware-handoff.md, "Calibration"):
// `{data root}/calibration/<first 32 hex of sha256("provider/model")>.jsonl`, one
// `{ at, confidence, ok }` line per advisor verdict. Numbers only: no text, prompt, answer or path.
// Appends and the compaction (to the newest entries once the file holds twice as many) run under an
// exclusive `<file>.lock`, so a compaction never drops an entry another writer appended.
import { createHash, randomBytes } from "node:crypto";
import { appendFile, link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CALIBRATION_MAX_ENTRIES,
  calibrationEntrySchema,
  parseCalibrationLines,
  type CalibrationEntry,
} from "./confidence-calibration.js";

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;

export function calibrationFilePath(dataRoot: string, model: { providerId: string; modelId: string }): string {
  const hash = createHash("sha256").update(`${model.providerId}/${model.modelId}`).digest("hex").slice(0, 32);
  return join(dataRoot, "calibration", `${hash}.jsonl`);
}

export async function readCalibration(dataRoot: string, model: { providerId: string; modelId: string }): Promise<CalibrationEntry[]> {
  try {
    return parseCalibrationLines(await readFile(calibrationFilePath(dataRoot, model), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Moves a stale lock aside atomically: only one taker's rename succeeds. The moved file is removed
 * only when it still holds the token that was judged stale; a fresh lock moved by a racing taker is
 * linked back (never over another lock).
 */
async function takeOverStaleLock(lock: string): Promise<boolean> {
  const judged = await readFile(lock, "utf8").catch(() => undefined);
  if (judged === undefined) return true;
  const aside = `${lock}.${randomBytes(6).toString("hex")}.stale`;
  try {
    await rename(lock, aside);
  } catch {
    return true; // Another taker moved it first; try to take the lock again.
  }
  const moved = await readFile(aside, "utf8").catch(() => "");
  if (moved === judged) {
    await rm(aside, { force: true });
    return true;
  }
  await link(aside, lock).catch(() => undefined);
  await rm(aside, { force: true });
  return false;
}

/** Runs `work` holding `<path>.lock` (created exclusively; one older than 10 s is taken over). */
async function withFileLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(token);
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS && (await takeOverStaleLock(lock))) continue;
      if (Date.now() > deadline) throw new Error("The calibration file is busy.");
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
    }
  }
  try {
    return await work();
  } finally {
    // Remove only our own lock.
    const current = await readFile(lock, "utf8").catch(() => "");
    if (current === token) await rm(lock, { force: true });
  }
}

export async function recordCalibrationEntry(
  dataRoot: string,
  model: { providerId: string; modelId: string },
  entry: CalibrationEntry,
): Promise<void> {
  const valid = calibrationEntrySchema.parse(entry);
  const path = calibrationFilePath(dataRoot, model);
  await mkdir(join(dataRoot, "calibration"), { recursive: true, mode: 0o700 });
  await withFileLock(path, async () => {
    await appendFile(path, `${JSON.stringify(valid)}\n`, { mode: 0o600 });
    const text = await readFile(path, "utf8");
    if (text.split("\n").length <= CALIBRATION_MAX_ENTRIES * 2) return;
    const kept = parseCalibrationLines(text);
    const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, kept.map((item) => JSON.stringify(item)).join("\n") + "\n", { mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  });
}
