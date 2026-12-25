import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { DatasetCatalogDownload, DatasetCatalogProvider } from "@orvlet/shared/train-and-export";
import { StaleTransferError } from "./datasetCatalogV153Row1418Providers.js";

const MAX_DATASET_BYTES = 256 * 1024 * 1024;

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  const target = resolve(directory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Dataset download storage must not be a symlink or non-directory.");
  if ((info.mode & 0o077) !== 0) throw new Error("Dataset download storage must be private to this user.");
  await realpath(target);
}

export function downloadIdentity(provider: DatasetCatalogProvider, repoId: string, revision: string, filePath: string): string {
  return createHash("sha256").update(JSON.stringify([provider, repoId, revision, filePath])).digest("hex");
}

export function safeFilename(value: string): string {
  const safe = value.normalize("NFC").replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "_").slice(0, 180);
  return safe || "dataset-file";
}

export async function validCompletedFile(record: DatasetCatalogDownload): Promise<boolean> {
  if (!record.localPath) return false;
  try {
    const info = await lstat(record.localPath);
    if (info.isSymbolicLink() || !info.isFile() || info.size !== record.receivedBytes) return false;
    return !record.sha256 || await hashFile(record.localPath) === record.sha256;
  } catch { return false; }
}

export async function regularFileSize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Dataset partial download must be a regular file.");
    if (info.size > MAX_DATASET_BYTES) throw new Error("Saved partial dataset exceeds the supported size limit.");
    return info.size;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return 0;
    throw error;
  }
}

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Git's object id for a file: SHA-1 over `blob <size>\0` followed by the bytes. */
export async function hashGitBlob(path: string): Promise<string> {
  const info = await lstat(path);
  const hash = createHash("sha1");
  hash.update(`blob ${info.size}\0`);
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function strongETag(response: Response): string | undefined {
  const value = response.headers.get("x-linked-etag") ?? response.headers.get("etag");
  return value && !value.startsWith("W/") ? value.slice(0, 512) : undefined;
}

export function safeContentLength(value: string | null): number | undefined {
  if (!value || !/^\d+$/u.test(value)) return undefined;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

export function rangeTotal(response: Response): number | undefined {
  const match = /^bytes \d+-\d+\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
  return match ? Number(match[1]) : undefined;
}

export function assertContentRange(response: Response, offset: number, expectedBytes?: number): void {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(response.headers.get("content-range") ?? "");
  if (!match || Number(match[1]) !== offset || Number(match[2]) < offset) throw new StaleTransferError("The provider returned a byte range that cannot safely resume this file.");
  const total = match[3] === "*" ? undefined : Number(match[3]);
  if (expectedBytes !== undefined && total !== expectedBytes) throw new StaleTransferError("The resumed file size no longer matches the pinned revision.");
}

export function toPublicError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "The dataset download could not be completed.";
}
