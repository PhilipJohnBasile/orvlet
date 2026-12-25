// The last model a user picked in a provider host, and the revision it was picked at
// (specs/orvlet-engine-last-model-resume-row-2281.md). The keeper writes it after every successful
// `load`; `orvlet engine up` reads it and resumes only an exact id whose files still have the same
// content revision. Nothing here starts a download.
import { createHash } from "node:crypto";
import { chmod, lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { z } from "zod";
import { ensurePrivateFolder } from "./record.js";

const lastModelFile = "last-model.json";

export const engineLastModelSchema = z
  .object({
    version: z.literal(1),
    modelId: z.string().min(1).max(2048),
    format: z.string().max(32),
    path: z.string().max(4096),
    sizeBytes: z.number().int().nonnegative(),
    /** 64-hex content revision, or null for a folder with no recorded manifest. */
    revisionDigest: z.string().regex(/^[0-9a-f]{64}$/u).nullish(),
    savedAt: z.number().int().nonnegative(),
  })
  .strict();
export type EngineLastModel = z.infer<typeof engineLastModelSchema>;

/** Reads the keeper's record; an unreadable or invalid file is ignored and removed. */
export async function readEngineLastModel(folder: string): Promise<EngineLastModel | undefined> {
  try {
    const text = await readFile(join(folder, lastModelFile), "utf8");
    const parsed = engineLastModelSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      await rm(join(folder, lastModelFile), { force: true }).catch(() => undefined);
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

/** Writes the record atomically in the private keeper folder, mode 0600. */
export async function writeEngineLastModel(folder: string, record: EngineLastModel): Promise<void> {
  await ensurePrivateFolder(folder);
  const target = join(folder, lastModelFile);
  const temporary = `${target}.${process.pid}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(engineLastModelSchema.parse(record))}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The content revision of an installed model folder, matching the engine's `ModelRevisionStore`:
 * a link into `<models>/.revisions/<sha256>` names itself; else SHA-256 of `flint-int4.json`; else
 * SHA-256 of the sorted `path:sha256` lines in `.orvlet-model.json`. Undefined when the folder has
 * no manifest the engine could pin.
 */
export async function modelRevisionDigest(modelPath: string): Promise<string | undefined> {
  try {
    const stat = await lstat(modelPath);
    if (stat.isSymbolicLink()) {
      const target = await realpath(modelPath);
      const name = basename(target);
      if (/^[0-9a-f]{64}$/u.test(name) && target.includes(`${sep}.revisions${sep}`)) return name;
    }
  } catch {
    return undefined;
  }
  const flint = join(modelPath, "flint-int4.json");
  if (await exists(flint)) {
    try {
      return sha256(await readFile(flint));
    } catch {
      return undefined;
    }
  }
  const recordPath = join(modelPath, ".orvlet-model.json");
  if (!(await exists(recordPath))) return undefined;
  try {
    const record = JSON.parse(await readFile(recordPath, "utf8")) as { files?: unknown };
    if (!Array.isArray(record.files) || record.files.length === 0 || record.files.length > 50_000) return undefined;
    const lines: string[] = [];
    for (const entry of record.files) {
      if (typeof entry !== "object" || entry === null) return undefined;
      const file = entry as { path?: unknown; sha256?: unknown };
      if (typeof file.path !== "string" || !file.path || typeof file.sha256 !== "string" || !file.sha256) return undefined;
      lines.push(`${file.path}:${file.sha256}`);
    }
    return sha256(lines.sort().join("\n"));
  } catch {
    return undefined;
  }
}

/** True when the recorded revision still describes the folder; both absent is a match. */
export function lastModelStillMatches(record: EngineLastModel, current: string | undefined): boolean {
  return (record.revisionDigest ?? undefined) === (current ?? undefined);
}
