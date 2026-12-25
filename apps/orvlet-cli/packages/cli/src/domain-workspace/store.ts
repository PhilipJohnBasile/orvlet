// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Private local stores for the domain workspaces (specs/health-record-timeline.md,
// specs/filing-cited-research.md, specs/legal-matter-research.md, specs/local-semantic-analytics.md):
// directories 0700, files 0600, atomic rename, SHA-256 provenance. No network.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export class DomainError extends Error {
  constructor(
    readonly code: "invalid_input" | "not_found" | "refused" | "permission" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

/** Exit codes shared by the domain commands: 1 usage or input error, 3 refused by a rule. */
export function exitCodeFor(error: unknown): number {
  return error instanceof DomainError && (error.code === "refused" || error.code === "permission") ? 3 : 1;
}

export function cliStoreRoot(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "cli");
}

export const sha256Text = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

export async function readJsonFile<T>(path: string, empty: () => T): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new DomainError("conflict", `The store ${path} is damaged and was left unchanged.`);
  }
}

/** Atomic private write: a 0600 temporary file renamed over the target. */
export async function writePrivateFile(path: string, data: string | Uint8Array): Promise<void> {
  await ensurePrivateDir(dirname(path));
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await writePrivateFile(path, `${JSON.stringify(value, null, 1)}\n`);
}

export type FileStatus = "ok" | "changed" | "missing";

/** Re-hashes a recorded file: `ok`, `changed` (another hash) or `missing` (unreadable). */
export async function recordedFileStatus(path: string, sha256: string): Promise<FileStatus> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return "missing";
    return (await sha256File(path)) === sha256 ? "ok" : "changed";
  } catch {
    return "missing";
  }
}

/** A regular file of at most `maxBytes`, read once. */
export async function readBoundedFile(path: string, maxBytes: number): Promise<Buffer> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new DomainError("not_found", `The file ${path} could not be read.`);
  }
  if (!info.isFile()) throw new DomainError("invalid_input", `${path} is not a regular file.`);
  if (info.size > maxBytes) {
    throw new DomainError("invalid_input", `${path} is larger than ${Math.round(maxBytes / 1024 / 1024)} MiB.`);
  }
  return await readFile(path);
}

export function shortId(prefix: string, seed: string): string {
  return `${prefix}-${sha256Text(seed).slice(0, 12)}`;
}
