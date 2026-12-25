/**
 * The sandbox entry file is written to disk.
 *
 * Why this file: the Windows command line holds 32,767 characters, so the payload can no longer be passed via argv. The harness's
 * {@link import("./child-source.js").renderChildEntry} rendered ESM is written to
 * `<cwd>/.orvlet/workflow-runs/<runId>.mjs`, and the spawn command line keeps only this path.
 *
 * The criteria:
 *   - The location is `.orvlet/workflow-runs/`, not mixed with the project-level saved workflows in `.orvlet/workflows/`;
 *   - The file is **not kept** the same (each run rewrites the same runId, archiving the actual execution body);
 *   - A `.gitignore` (`*`) is written here, created only once if absent, and the project's own `.gitignore` is never touched;
 *   - The project directory is not writable (read-only checkout, missing cwd, `.orvlet` is a regular file, ...) → falls back to
 *     `os.tmpdir()/orvlet-workflow-runs/` and emits a warning via `onWarning`; the run starts as usual, and a fallback failure
 *     is settled by the harness as a single failed outcome.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Non-fatal harness state reported to the caller; a bootstrap failure is logged as a warning. */
export interface HarnessWarning {
  kind: "entry_file_fallback";
  /** The project list (`<cwd>/.orvlet/workflow-runs`). */
  projectDir: string;
  /** The actual fallback directory. */
  fallbackDir: string;
  /** Message for a failed write to the project directory. */
  error: string;
}

export interface WriteChildEntryFileInput {
  cwd: string;
  runId: string;
  /** The rendered entry-file source code. */
  source: string;
  onWarning?: (warning: HarnessWarning) => void;
}

export interface ChildEntryFile {
  path: string;
  location: "project" | "tmpdir";
}

/** The list of entry files inside the project. */
export function workflowRunsDir(cwd: string): string {
  return join(cwd, ".orvlet", "workflow-runs");
}

/** The returned list (under the OS temporary directory, shared by the project). */
export function fallbackWorkflowRunsDir(): string {
  return join(tmpdir(), "orvlet-workflow-runs");
}

/** Sanitize the runId to the safe character set plus `_`, stripping filename characters such as the path separator. */
export function childEntryFileName(runId: string): string {
  return `${runId.replace(/[^A-Za-z0-9._-]/g, "_")}.mjs`;
}

export function writeChildEntryFile(input: WriteChildEntryFileInput): ChildEntryFile {
  const projectDir = workflowRunsDir(input.cwd);
  const fileName = childEntryFileName(input.runId);
  try {
    return { path: writeInto(projectDir, fileName, input.source), location: "project" };
  } catch (error) {
    const fallbackDir = fallbackWorkflowRunsDir();
    input.onWarning?.({
      kind: "entry_file_fallback",
      projectDir,
      fallbackDir,
      error: error instanceof Error ? error.message : String(error),
    });
    return { path: writeInto(fallbackDir, fileName, input.source), location: "tmpdir" };
  }
}

function writeInto(dir: string, fileName: string, source: string): string {
  mkdirSync(dir, { recursive: true });
  try {
    // `wx`: Created only in absence, the user changes this .gitignore Do not move it anymore.
    writeFileSync(join(dir, ".gitignore"), "*\n", { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
  const path = join(dir, fileName);
  writeFileSync(path, source, "utf8");
  return path;
}
