// Walks a workspace into a snapshot (specs/workspace-snapshots.md): bounded, no symlinks followed, no hidden or build folders,
// every cut and unreadable file recorded so the snapshot says it is incomplete. Reads files to hash them; sends nothing anywhere.
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { SNAPSHOT_LIMITS, buildSnapshot, extractSymbols, isTestFile, languageOf, sha256Hex, type FileEntry, type SnapshotIssue, type WorkspaceSnapshot } from "@orvlet/shared/workspace-snapshot";

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", "out", "target", ".next", ".venv", "venv", "__pycache__", ".cache", "coverage", "DerivedData"]);

export async function takeSnapshot(root: string, options: { includeHidden?: boolean; maxFiles?: number; maxFileBytes?: number } = {}): Promise<WorkspaceSnapshot> {
  const maxFiles = Math.min(options.maxFiles ?? SNAPSHOT_LIMITS.maxFiles, SNAPSHOT_LIMITS.maxFiles);
  const maxFileBytes = Math.min(options.maxFileBytes ?? SNAPSHOT_LIMITS.maxFileBytes, SNAPSHOT_LIMITS.maxFileBytes);
  const files: FileEntry[] = [];
  const issues: SnapshotIssue[] = [];
  let capped = false;
  async function walk(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      issues.push({ path: relative(root, directory) || ".", reason: `folder unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` });
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (capped) return;
      if (entry.isSymbolicLink()) continue;
      if (!options.includeHidden && entry.name.startsWith(".")) continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const path = relative(root, full).split(sep).join("/");
      if (files.length >= maxFiles) {
        capped = true;
        issues.push({ path: null, reason: `file limit of ${maxFiles} reached; later files are not listed` });
        return;
      }
      try {
        const stat = await lstat(full);
        if (stat.size > maxFileBytes) {
          issues.push({ path, reason: `larger than ${maxFileBytes} bytes; not read` });
          continue;
        }
        const data = await readFile(full);
        files.push({ path, sha256: sha256Hex(data), bytes: data.byteLength, language: languageOf(path), test: isTestFile(path), symbols: extractSymbols(path, data.toString("utf8")) });
      } catch (error) {
        issues.push({ path, reason: `unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` });
      }
    }
  }
  await walk(root);
  return buildSnapshot(files, issues);
}
