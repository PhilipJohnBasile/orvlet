// SPDX-License-Identifier: Apache-2.0
// Async file-span and HTTP byte-range I/O helpers for Row 3456 safetensors delta downloads
// (`specs/dec-2026-audit-council-upgrades.md`). Zero sync I/O; atomic temp-file writes.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

const COPY_CHUNK_BYTES = 1024 * 1024;

export async function readExact(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(out, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error("Unexpected EOF while reading local safetensors file.");
    offset += bytesRead;
  }
  return out;
}

export async function writeAll(
  handle: FileHandle,
  buffer: Uint8Array,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.byteLength - offset,
      position + offset,
    );
    if (bytesWritten === 0) throw new Error("Short write while assembling safetensors checkpoint.");
    offset += bytesWritten;
  }
}

export async function hashFileSpan(
  handle: FileHandle,
  start: number,
  length: number,
): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(1, length)));
  let remaining = length;
  let pos = start;
  while (remaining > 0) {
    const toRead = Math.min(chunk.length, remaining);
    const { bytesRead } = await handle.read(chunk, 0, toRead, pos);
    if (bytesRead === 0) throw new Error("Unexpected EOF while hashing local tensor span.");
    hash.update(chunk.subarray(0, bytesRead));
    pos += bytesRead;
    remaining -= bytesRead;
  }
  return hash.digest("hex");
}

export async function copyFileSpanAndHash(
  source: FileHandle,
  sourceOffset: number,
  dest: FileHandle,
  destOffset: number,
  length: number,
): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(1, length)));
  let remaining = length;
  let readPos = sourceOffset;
  let writePos = destOffset;
  while (remaining > 0) {
    const toRead = Math.min(chunk.length, remaining);
    const { bytesRead } = await source.read(chunk, 0, toRead, readPos);
    if (bytesRead === 0) throw new Error("Unexpected EOF while copying reused local tensor.");
    const slice = chunk.subarray(0, bytesRead);
    hash.update(slice);
    await writeAll(dest, slice, writePos);
    readPos += bytesRead;
    writePos += bytesRead;
    remaining -= bytesRead;
  }
  return hash.digest("hex");
}

export async function sha256File(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let pos = 0;
    while (pos < info.size) {
      const toRead = Math.min(chunk.length, info.size - pos);
      const { bytesRead } = await handle.read(chunk, 0, toRead, pos);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return { sha256: hash.digest("hex"), bytes: info.size };
  } finally {
    await handle.close();
  }
}

function parseContentRange(
  header: string | null,
): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/iu.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
    return null;
  }
  if (start > end || end >= total) return null;
  return { start, end, total };
}

export async function fetchHttpByteRange(
  url: string,
  startByte: number,
  endByteInclusive: number,
  fetchImpl: typeof fetch,
  extraHeaders: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal | undefined,
): Promise<
  { status: "ok"; bytes: Buffer; totalBytes: number } | { status: "unsupported"; reason: string }
> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      ...extraHeaders,
      Range: `bytes=${startByte}-${endByteInclusive}`,
    },
    signal,
  });
  if (response.status === 200 || response.status === 416 || response.status === 501) {
    await response.body?.cancel().catch(() => undefined);
    return {
      status: "unsupported",
      reason: `Remote server answered HTTP ${response.status} to byte-range request.`,
    };
  }
  if (response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Remote range request failed with HTTP ${response.status}.`);
  }
  const parsedRange = parseContentRange(response.headers.get("content-range"));
  const expectedLength = endByteInclusive - startByte + 1;
  if (!parsedRange || parsedRange.start !== startByte || parsedRange.end !== endByteInclusive) {
    await response.body?.cancel().catch(() => undefined);
    return {
      status: "unsupported",
      reason: "Remote server returned an unexpected Content-Range header.",
    };
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength !== expectedLength) {
    return {
      status: "unsupported",
      reason: "Remote byte-range payload length did not match requested span.",
    };
  }
  return { status: "ok", bytes, totalBytes: parsedRange.total };
}

/** Downloads a file atomically to `destinationPath`, verifying `expectedFileSha256` when supplied. */
export async function downloadFileAtomically(options: {
  readonly remoteUrl: string;
  readonly destinationPath: string;
  readonly expectedFileSha256?: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}): Promise<{ bytesDownloaded: number; sha256: string }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  await mkdir(dirname(options.destinationPath), { recursive: true });
  const tmpPath = `${options.destinationPath}.${randomUUID()}.tmp`;
  const response = await fetchImpl(options.remoteUrl, {
    method: "GET",
    headers: options.headers ? { ...options.headers } : undefined,
    signal: options.signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Remote file download failed with HTTP ${response.status}.`);
  }
  const hash = createHash("sha256");
  let bytesDownloaded = 0;
  const handle = await open(tmpPath, "wx");
  try {
    if (response.body) {
      for await (const rawChunk of response.body) {
        const chunk = Buffer.from(rawChunk);
        hash.update(chunk);
        await writeAll(handle, chunk, bytesDownloaded);
        bytesDownloaded += chunk.byteLength;
      }
    } else {
      const chunk = Buffer.from(await response.arrayBuffer());
      hash.update(chunk);
      await writeAll(handle, chunk, 0);
      bytesDownloaded = chunk.byteLength;
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  const sha256 = hash.digest("hex");
  if (options.expectedFileSha256 && sha256 !== options.expectedFileSha256.toLowerCase()) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw new Error("Downloaded file SHA-256 did not match expected digest.");
  }
  await rename(tmpPath, options.destinationPath);
  return { bytesDownloaded, sha256 };
}
