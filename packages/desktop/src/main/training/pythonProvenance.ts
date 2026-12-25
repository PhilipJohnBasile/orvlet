import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";

/**
 * Physical identity of the interpreter the user selected for the Python add-on
 * (specs/train-and-export.md, "Selection provenance and restart"). Main records it when the choice
 * is saved and compares it before every training use and state read; it never replaces the choice.
 */
export interface InterpreterProvenance {
  /** The executable after resolving every symlink (a venv's `python3` resolves to its base binary). */
  readonly realPath: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** Inode and status-change time: a rewrite in place changes ctime even when mtime is restored. */
  readonly ino?: number;
  readonly ctimeMs?: number;
  /** What the interpreter reported when it was chosen (informational; packages may be upgraded). */
  readonly version: string;
}

const HASH_LIMIT_BYTES = 512 * 1024 * 1024;

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function captureProvenance(python: string, version: string): Promise<InterpreterProvenance> {
  const realPath = await realpath(python);
  const info = await stat(realPath);
  if (!info.isFile() || info.size > HASH_LIMIT_BYTES) throw new Error(`${python} does not resolve to a regular executable file.`);
  const sha256 = await sha256Of(realPath);
  return { realPath, sha256, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, ctimeMs: info.ctimeMs, version };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Parses the persisted record; anything malformed counts as absent. */
export function parseProvenance(value: unknown): InterpreterProvenance | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { realPath, sha256, size, mtimeMs, ino, ctimeMs, version } = value as Record<string, unknown>;
  if (typeof realPath !== "string" || typeof version !== "string") return undefined;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) return undefined;
  if (!finite(size) || !finite(mtimeMs)) return undefined;
  return { realPath, sha256, size, mtimeMs, ...(finite(ino) ? { ino } : {}), ...(finite(ctimeMs) ? { ctimeMs } : {}), version };
}

/**
 * Compares the interpreter on disk with the record. Returns the reason it no longer matches, or
 * undefined when it is the same file content. The stat fast path (same real path, size, mtime,
 * inode and ctime) skips hashing for state reads; `alwaysHash` (every train, fuse and export start)
 * always hashes. A moved or retouched file with identical bytes is still the same interpreter.
 */
export async function provenanceProblem(
  python: string,
  recorded: InterpreterProvenance,
  options: { alwaysHash?: boolean } = {},
): Promise<string | undefined> {
  let realPath: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    realPath = await realpath(python);
    info = await stat(realPath);
  } catch {
    return `The selected Python ${python} is missing. Choose it again or forget it.`;
  }
  const sameStat =
    realPath === recorded.realPath &&
    info.size === recorded.size &&
    info.mtimeMs === recorded.mtimeMs &&
    recorded.ino !== undefined &&
    recorded.ctimeMs !== undefined &&
    info.ino === recorded.ino &&
    info.ctimeMs === recorded.ctimeMs;
  if (sameStat && options.alwaysHash !== true) return undefined;
  let digest: string;
  try {
    digest = await sha256Of(realPath);
  } catch {
    return `The selected Python ${python} cannot be read. Choose it again or forget it.`;
  }
  if (digest === recorded.sha256) return undefined;
  return `The selected Python ${python} changed since you chose it (it was Python ${recorded.version}, SHA-256 ${recorded.sha256.slice(0, 12)}; it is now ${digest.slice(0, 12)}). Choose it again to confirm it.`;
}
