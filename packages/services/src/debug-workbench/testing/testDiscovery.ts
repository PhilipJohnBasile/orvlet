// Test file discovery for the Test Explorer (specs/test-explorer.md, "Discovery"). Read-only: it
// walks the workspace asynchronously and scans sources; it never runs workspace code.
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TestExplorerItem } from "@orvlet/shared/debug-workbench";
import { importsNodeTest, scanTestSource } from "@orvlet/shared/test-explorer";

export const DISCOVERY_LIMITS = { entries: 20_000, files: 2_000, fileBytes: 1024 * 1024, items: 20_000 } as const;

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", "out", "coverage"]);
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]s)$/u;
const TEST_NAME = /^(?:test|test-.+|.+[.\-_]test)\.(?:[cm]?[jt]s)$/u;

export interface DiscoveredFile {
  path: string;
  items: TestExplorerItem[];
}

export interface DiscoveryResult {
  files: DiscoveredFile[];
  /** Why the scan stopped early, when it did. */
  truncated?: string;
}

/** Node's default test file patterns, for JavaScript and TypeScript files. */
export function isTestFileCandidate(name: string, insideTestDirectory: boolean): boolean {
  if (!SOURCE_EXTENSION.test(name) || name.endsWith(".d.ts")) return false;
  return insideTestDirectory || TEST_NAME.test(name);
}

export async function discoverNodeTests(root: string, signal?: AbortSignal): Promise<DiscoveryResult> {
  const candidates: string[] = [];
  let visited = 0;
  let truncated: string | undefined;
  const queue: Array<{ directory: string; insideTest: boolean }> = [{ directory: root, insideTest: false }];
  while (queue.length > 0 && !truncated) {
    if (signal?.aborted) throw new Error("Discovery was cancelled.");
    const { directory, insideTest } = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      visited += 1;
      if (visited > DISCOVERY_LIMITS.entries) {
        truncated = `The scan stopped after ${DISCOVERY_LIMITS.entries.toLocaleString("en-US")} files and folders.`;
        break;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
        queue.push({ directory: join(directory, entry.name), insideTest: insideTest || entry.name === "test" });
      } else if (entry.isFile() && isTestFileCandidate(entry.name, insideTest)) {
        candidates.push(join(directory, entry.name));
        if (candidates.length >= DISCOVERY_LIMITS.files * 4) {
          truncated = "The scan stopped: too many candidate test files.";
          break;
        }
      }
    }
  }
  const files: DiscoveredFile[] = [];
  let itemCount = 0;
  for (const path of candidates) {
    if (files.length >= DISCOVERY_LIMITS.files) {
      truncated ??= `Only the first ${DISCOVERY_LIMITS.files.toLocaleString("en-US")} test files are listed.`;
      break;
    }
    if (signal?.aborted) throw new Error("Discovery was cancelled.");
    try {
      const info = await stat(path);
      if (info.size > DISCOVERY_LIMITS.fileBytes) continue;
      const source = await readFile(path, "utf8");
      if (!importsNodeTest(source)) continue;
      const items = scanTestSource(path, source, Math.max(0, DISCOVERY_LIMITS.items - itemCount));
      itemCount += items.length;
      files.push({ path, items });
    } catch {
      // A file that disappeared or cannot be read is not a test file.
    }
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files, ...(truncated ? { truncated } : {}) };
}
