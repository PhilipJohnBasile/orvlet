/**
 * Reads a whole text file the user chose through the Local Host's file service, in ranges, and
 * decodes it once (a range can end inside a UTF-8 character). Refuses files over `maxBytes`.
 */
export interface FileRangeReader {
  stat(params: { path: string }): Promise<{ size?: number; isFile?: boolean; type?: string }>;
  readFileRange(params: { path: string; offset: number; length: number }): Promise<Uint8Array>;
}

const RANGE_BYTES = 1024 * 1024;

export async function readLocalFileText(
  files: FileRangeReader,
  path: string,
  maxBytes: number,
): Promise<string> {
  const info = await files.stat({ path });
  const size = typeof info.size === "number" ? info.size : 0;
  if (size > maxBytes) {
    throw new Error(`The file is larger than ${Math.round(maxBytes / (1024 * 1024))} MiB.`);
  }
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < size) {
    const chunk = await files.readFileRange({ path, offset, length: Math.min(RANGE_BYTES, size - offset) });
    if (chunk.byteLength === 0) break;
    chunks.push(chunk);
    offset += chunk.byteLength;
  }
  const all = new Uint8Array(offset);
  let position = 0;
  for (const chunk of chunks) {
    all.set(chunk, position);
    position += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(all);
}
