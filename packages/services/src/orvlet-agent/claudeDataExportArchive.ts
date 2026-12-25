import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { readMcpBundleArchive, readMcpBundleEntryAsync } from "#src/mcp-bundles/mcpBundleZip.js";

const MAX_ARCHIVE = 100 * 1024 * 1024,
  MAX_JSON = 20 * 1024 * 1024;

/** Reads one selected local ZIP snapshot; nothing is extracted or fetched. */
export async function readClaudeDataExportArchive(
  path: string,
): Promise<{ fileName: string; sha256: string; value: unknown }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
    throw new Error("The selected archive could not be opened.");
  });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_ARCHIVE)
      throw new Error("Choose a regular ZIP file no larger than 100 MiB.");
    while (size <= MAX_ARCHIVE) {
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, MAX_ARCHIVE + 1 - size));
      const read = await handle.read(buffer, 0, buffer.length, null);
      if (!read.bytesRead) break;
      chunks.push(buffer.subarray(0, read.bytesRead));
      size += read.bytesRead;
    }
    if (size > MAX_ARCHIVE) throw new Error("The ZIP exceeds the 100 MiB read limit.");
  } finally {
    await handle.close();
  }
  const bytes = Buffer.concat(chunks, size);
  let archive: ReturnType<typeof readMcpBundleArchive>;
  try {
    archive = readMcpBundleArchive(bytes, { strictReadOnly: true });
  } catch {
    throw new Error(
      "The ZIP is corrupt or uses unsafe entries, encryption, ZIP64, multipart data or unsupported compression.",
    );
  }
  if (archive.entries.length > 10_000 || archive.signature || archive.malformedSignature)
    throw new Error("The archive has too many entries or an unsupported signed-bundle layout.");
  const candidates = archive.entries.filter(
    (entry) =>
      entry.kind === "file" && entry.path.split("/").at(-1)?.toLowerCase() === "conversations.json",
  );
  if (candidates.length !== 1)
    throw new Error(
      "Choose an export with exactly one conversations.json file; no candidate was selected automatically.",
    );
  const entry = candidates[0]!;
  if (entry.path.split("/").length > 2 || entry.uncompressedSize > MAX_JSON)
    throw new Error(
      "conversations.json must be at the root or below one wrapper folder, and no larger than 20 MiB.",
    );
  let value: unknown;
  try {
    const data = await readMcpBundleEntryAsync(archive, entry);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/^\uFEFF/u, "");
    value = JSON.parse(text);
  } catch {
    throw new Error(
      "conversations.json failed decompression, integrity, UTF-8 or JSON validation.",
    );
  }
  return {
    fileName: basename(path).slice(0, 255),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    value,
  };
}
