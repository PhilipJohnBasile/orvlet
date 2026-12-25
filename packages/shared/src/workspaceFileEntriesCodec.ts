import type { WorkspaceFileEntry } from "@orvlet/shared";

/**
 * Workspace column decoding for file entries (dedicated to worker/transmission process transfer, with zero operation dependencies).
 * each line is `type\trelativePath` — name is the last segment of relativePath, path is
 * composed against rootPath and not repeated (37k tests 65.7MB → ~25MB).
 * Unix file names can contain \t, \n, \\, repaired when packing and reverted when unpacking.
 *
 * Transmission form choice (performance limits):
 * - RPC returns a bare string: the framework's String fast path (for the length) + raw bytes,
 *   avoiding the JSON.stringify/parse overhead of an Object containing a large \t\n string (measured 6-9s);
 * - No single message exceeds WORKSPACE_FILE_ENTRIES_CHUNK_SIZE (~4MB): a large message makes renderer
 *   reassembly at the receiving end a seconds-level main-thread long task (measured 4.6-6.3s); chunked pulling + chunks to yield
 *   after the event loop, the main thread handles only one small chunk at any time (~50ms), the entry point is never frozen.
 */
const FIELD_SEPARATOR = "\t";
const LINE_SEPARATOR = "\n";

/** Target size of a single chunk (number of characters); the caller pulls totalLength in chunks. */
export const WORKSPACE_FILE_ENTRIES_CHUNK_SIZE = 4_000_000;

function escapeField(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n");
}

// The rule is a one-time reversal (several times faster than a character loop; saves 37 seconds of worker time).
const UNESCAPE_PATTERN = /\\(.)/g;

function unescapeField(value: string): string {
  return value.replace(UNESCAPE_PATTERN, (match, char: string) => {
    if (char === "t") {
      return "\t";
    }
    if (char === "n") {
      return "\n";
    }
    return char;
  });
}

export function packWorkspaceFileEntries(entries: WorkspaceFileEntry[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    lines.push(`${entry.type}${FIELD_SEPARATOR}${escapeField(entry.relativePath)}`);
  }
  return lines.join(LINE_SEPARATOR);
}

/**
 * Remove and restore the full entries: name take relativePath The last section, path by rootPath to draw out
 * (rootPath Compatible with the end of the separator or not; Windows Under Use \, The rest use /).
 */
export function unpackWorkspaceFileEntries(packed: string, rootPath: string): WorkspaceFileEntry[] {
  if (packed.length === 0) {
    return [];
  }
  const separator = rootPath.includes("\\") ? "\\" : "/";
  const prefix =
    rootPath.endsWith("/") || rootPath.endsWith("\\") ? rootPath : `${rootPath}${separator}`;
  const lines = packed.split(LINE_SEPARATOR);
  const entries: WorkspaceFileEntry[] = [];
  for (const line of lines) {
    if (!line) {
      continue;
    }
    const tabAt = line.indexOf(FIELD_SEPARATOR);
    if (tabAt === -1) {
      continue;
    }
    const relativePath = unescapeField(line.slice(tabAt + 1));
    const lastSlash = relativePath.lastIndexOf("/");
    // Windows root to down posix The relative route separator is also replaced \, Keep with node:path.join of consensus.
    const pathPart = separator === "/" ? relativePath : relativePath.split("/").join("\\");
    entries.push({
      name: lastSlash === -1 ? relativePath : relativePath.slice(lastSlash + 1),
      path: `${prefix}${pathPart}`,
      relativePath,
      type: line.slice(0, tabAt) === "directory" ? "directory" : "file",
    });
  }
  return entries;
}
