// Dry run of a shell command before approving it (specs/command-dry-run.md). The project is cloned
// with APFS clonefile (`cp -c`); a worktree's or submodule's Git folder is copied too, so the clone
// has no pointer into the original's Git data. The command runs in the clone under the command
// sandbox (workspace write in the clone, no network, the original project and its Git folders
// protected, a private temporary folder in place of the shared ones and the tool caches), the clone
// is compared with the original and everything is deleted. Nothing outside the scratch folder is
// written.
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createTwoFilesPatch } from "diff";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import { makeCloneGitPrivate } from "@orvlet/shared/command-sandbox-spawn";
import type { ExecutionRequest } from "@orvlet/contracts";
import {
  commandDryRunParamsSchema,
  type CommandDryRunChange,
  type CommandDryRunResult,
} from "@orvlet/shared/command-dry-run";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 120_000;
const OUTPUT_BYTES = 64 * 1024;
const MAX_FILES = 100_000;
const MAX_CHANGES = 200;
const MAX_PATCH_SOURCE_BYTES = 256 * 1024;
const SKIPPED_DIRECTORIES = new Set([".git"]);

interface Entry {
  size: number;
  mtimeMs: number;
  kind: "file" | "link" | "dir" | "other";
}

async function listTree(root: string, budget: { files: number }): Promise<Map<string, Entry> | undefined> {
  const entries = new Map<string, Entry>();
  const walk = async (dir: string): Promise<boolean> => {
    for (const dirent of await readdir(dir, { withFileTypes: true })) {
      // `.git` is skipped as a folder, and as a worktree's or submodule's pointer file (the clone's
      // points at its private copy).
      if (SKIPPED_DIRECTORIES.has(dirent.name)) continue;
      const path = join(dir, dirent.name);
      const rel = relative(root, path).split(sep).join("/");
      const info = await lstat(path);
      if (--budget.files < 0) return false;
      const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
      entries.set(rel, { size: info.size, mtimeMs: info.mtimeMs, kind });
      if (kind === "dir" && !(await walk(path))) return false;
    }
    return true;
  };
  return (await walk(root)) ? entries : undefined;
}

function isBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8_000).includes(0);
}

async function describeChange(
  path: string,
  status: CommandDryRunChange["status"],
  original: string,
  clone: string,
): Promise<CommandDryRunChange> {
  const read = (root: string) => readFile(join(root, path)).catch(() => Buffer.alloc(0));
  const before = status === "added" ? Buffer.alloc(0) : await read(original);
  const after = status === "deleted" ? Buffer.alloc(0) : await read(clone);
  if (isBinary(before) || isBinary(after)) return { path, status, binary: true };
  if (before.length > MAX_PATCH_SOURCE_BYTES || after.length > MAX_PATCH_SOURCE_BYTES) return { path, status };
  const patch = createTwoFilesPatch(
    status === "added" ? "/dev/null" : `a/${path}`,
    status === "deleted" ? "/dev/null" : `b/${path}`,
    before.toString("utf8"),
    after.toString("utf8"),
  );
  return { path, status, patch };
}

/** Files added, modified or deleted in the clone compared with the original (`.git` is skipped). */
export async function compareTrees(
  original: string,
  clone: string,
): Promise<{ changes: CommandDryRunChange[]; truncated: boolean }> {
  const before = await listTree(original, { files: MAX_FILES });
  const after = await listTree(clone, { files: MAX_FILES });
  if (!before || !after) return { changes: [], truncated: true };
  const changed: { path: string; status: CommandDryRunChange["status"] }[] = [];
  for (const [path, entry] of after) {
    if (entry.kind === "dir") continue;
    const old = before.get(path);
    if (!old || old.kind === "dir") {
      changed.push({ path, status: "added" });
    } else if (old.size !== entry.size || old.mtimeMs !== entry.mtimeMs || old.kind !== entry.kind) {
      // Same size and time after a preserving clone: unchanged. Otherwise compare the bytes.
      const [a, b] = await Promise.all([
        readFile(join(original, path)).catch(() => undefined),
        readFile(join(clone, path)).catch(() => undefined),
      ]);
      if (!a || !b || !a.equals(b)) changed.push({ path, status: "modified" });
    }
  }
  for (const [path, entry] of before) {
    if (entry.kind !== "dir" && !after.has(path)) changed.push({ path, status: "deleted" });
  }
  changed.sort((x, y) => x.path.localeCompare(y.path));
  const listed = changed.slice(0, MAX_CHANGES);
  return {
    changes: await Promise.all(listed.map((change) => describeChange(change.path, change.status, original, clone))),
    truncated: changed.length > listed.length,
  };
}

export async function dryRunCommandOp(
  _context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<CommandDryRunResult> {
  const params = parseParams(commandDryRunParamsSchema, rawParams);
  if (process.platform !== "darwin") {
    return { ok: false, error: "A dry run needs macOS: it clones the project with APFS." };
  }
  let original: string;
  try {
    original = await realpath(params.workspace.workspacePath);
  } catch {
    return { ok: false, error: "The project folder cannot be read." };
  }
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-dry-run-"));
  try {
    const clone = join(scratch, basename(original));
    try {
      // -c: clonefile(2), so the copy costs no disk space and fails rather than copying bytes.
      await execFileAsync("/bin/cp", ["-c", "-R", "-p", original, clone], { timeout: TIMEOUT_MS });
    } catch {
      return { ok: false, error: "The project could not be cloned. A dry run needs the project on an APFS volume." };
    }
    let protectedRoots: string[];
    try {
      ({ protectedRoots } = await makeCloneGitPrivate({
        originalRoot: original,
        cloneRoot: clone,
        scratchRoot: scratch,
        copyTree: async (source, target) => {
          await execFileAsync("/bin/cp", ["-c", "-R", "-p", source, target], { timeout: TIMEOUT_MS });
        },
      }));
    } catch {
      return { ok: false, error: "The project's Git folder could not be copied for the dry run." };
    }
    const privateTemporaryRoot = join(scratch, "tmp");
    await mkdir(privateTemporaryRoot, { recursive: true });
    const executionPort = createNodeExecutionAdapter({
      workspaceScope: { workspaceRoot: clone },
      outputRootDir: join(scratch, "output"),
    });
    const state = await executionPort.resolveCommandSandbox?.({ workspaceRoot: clone });
    if (!state || state.enforcement === "none") {
      return { ok: false, error: "A dry run needs the command sandbox, which this system cannot enforce." };
    }
    const requestedCwd = params.cwd && isAbsolute(params.cwd) ? resolve(params.cwd) : original;
    const rel = relative(original, requestedCwd);
    const cwd = rel.startsWith("..") || isAbsolute(rel) ? clone : join(clone, rel);
    const request: ExecutionRequest = {
      command: { mode: "shell", command: params.command, shellProfile: "posix-bash" },
      cwd,
      timeoutMs: TIMEOUT_MS,
      outputLimit: { maxInlineBytes: OUTPUT_BYTES, maxBufferBytes: OUTPUT_BYTES, persistOutput: "none" },
      sandbox: {
        enabled: true,
        enforcement: {
          mode: "workspace-write",
          network: "off",
          workspaceRoot: clone,
          protectedRoots: [original, ...protectedRoots],
          privateTemporaryRoot,
        },
      },
    };
    const result = await executionPort.run(request);
    await (executionPort as { close?: () => Promise<void> }).close?.();
    const { changes, truncated } = await compareTrees(original, clone);
    return {
      ok: true,
      exitCode: result.exitCode ?? null,
      timedOut: result.status === "timed_out",
      stdout: result.stdout.text,
      stderr: result.stderr.text,
      changes,
      truncated,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
