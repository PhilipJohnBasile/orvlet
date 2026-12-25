// Spec: specs/worktrees.md, "Verified parking capture". Capture never authorizes removal.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import type { GitWorktreeMetadata } from "@orvlet/shared";
import {
  captureUncommittedChanges,
  CARRY_MAX_FILE_BYTES,
  CARRY_MAX_UNTRACKED_FILES,
  type WorktreeGitRunner,
} from "./worktreeCarry.js";

const oid = z.string().regex(/^[0-9a-f]{40,64}$/u);
const recoveryId = z.string().uuid();
const copiedFile = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    mode: z.number().int().min(0).max(0o777),
    bytes: z.number().int().min(0).max(CARRY_MAX_FILE_BYTES),
  })
  .strict();
const manifestSchema = z
  .object({
    version: z.literal(1),
    recoveryId,
    createdAt: z.string().datetime(),
    repoRoot: z.string().min(1),
    worktreePath: z.string().min(1),
    workspaceIdentity: z.string().min(1),
    parentProjectIdentity: z.string().min(1).optional(),
  taskId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u),
    branch: z.string().min(1),
    head: oid,
    indexTree: oid,
    recoveryCommit: oid,
    stashCommit: oid.nullable(),
    ref: z.string().min(1),
    files: z.array(copiedFile).max(CARRY_MAX_UNTRACKED_FILES),
    workingFiles: z.array(copiedFile).max(10_000).optional(),
    missingTrackedFiles: z.array(z.string().min(1)).max(10_000).optional(),
    reclaimAllowed: z.literal(false),
  })
  .strict();
export type WorktreeParkingManifest = z.infer<typeof manifestSchema>;
export const worktreeParkingRequestSchema = z
  .object({
    workspacePath: z.string().min(1),
    workspaceIdentity: z.string().optional(),
    worktreePath: z.string().min(1),
    worktreeIdentity: z.string().optional(),
    confirm: z.literal(true),
  })
  .strict();
export type WorktreeParkingRequest = z.infer<typeof worktreeParkingRequestSchema>;
export interface WorktreeParkingCapture {
  manifest: WorktreeParkingManifest;
  manifestPath: string;
  reclaimAllowed: false;
}

function hash(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function safePath(path: string): boolean {
  return (
    path !== ".git" &&
    !path.startsWith(".git/") &&
    !isAbsolute(path) &&
    !path.split(/[\\/]/u).some((part) => part === ".." || part === "" || part === ".") &&
    !path.includes("\0")
  );
}
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
export function parkingGitRunner(run: WorktreeGitRunner): WorktreeGitRunner {
  return async (cwd, args, extra) => {
    const result = await run(
      cwd,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      { maxOutputBytes: 16 * 1024 * 1024, ...extra },
    );
    if (result.exitCode !== 0 || result.timedOut || result.outputTruncated || result.orphaned)
      throw new Error(
        "Parking capture could not complete a Git operation. The original checkout is retained.",
      );
    return result;
  };
}
async function output(run: WorktreeGitRunner, cwd: string, args: string[]): Promise<string> {
  return (await run(cwd, args)).stdout;
}
async function syncWrite(path: string, bytes: string | Uint8Array, mode = 0o600): Promise<void> {
  const file = await open(path, "wx", mode);
  try {
    await file.writeFile(bytes);
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
}
async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
export async function parkingFileBytes(root: string, path: string): Promise<{ bytes: Buffer; mode: number }> {
  if (!safePath(path)) throw new Error("Parking capture refused an unsafe file path.");
  const target = join(root, path);
  const resolved = await realpath(target);
  if (!inside(root, resolved))
    throw new Error("Parking capture refused a file outside the checkout.");
  // Ancestor links are refused too, even when they point inside the checkout.
  let cursor = root;
  for (const part of path.split("/")) {
    cursor = join(cursor, part);
    if ((await lstat(cursor)).isSymbolicLink())
      throw new Error("Parking capture does not support symbolic links.");
  }
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > CARRY_MAX_FILE_BYTES)
      throw new Error("Parking capture requires regular files no larger than 5 MiB.");
    const bytes = await file.readFile();
    if (bytes.length > CARRY_MAX_FILE_BYTES)
      throw new Error("A file grew beyond the parking capture limit.");
    return { bytes, mode: info.mode & 0o777 };
  } finally {
    await file.close();
  }
}
export async function parkingCheckoutState(
  run: WorktreeGitRunner,
  root: string,
): Promise<{
  head: string;
  indexTree: string;
  branch: string;
  fingerprint: string;
  untracked: string[];
  files: Array<[string, string, number]>;
  workingFiles: WorktreeParkingManifest["files"];
  missingTrackedFiles: string[];
}> {
  for (const name of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "sequencer",
    "rebase-merge",
    "rebase-apply",
  ]) {
    const path = (
      await output(run, root, ["rev-parse", "--path-format=absolute", "--git-path", name])
    ).trim();
    if (!isAbsolute(path))
      throw new Error("Parking capture could not determine Git operation state.");
    const exists = await lstat(path)
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
    if (exists)
      throw new Error("Finish or abort the current Git operation before parking capture.");
  }
  const flags = await output(run, root, ["ls-files", "-v", "-z"]);
  if (flags.split("\0").some((line) => /^[a-zS] /u.test(line)))
    throw new Error("Parking capture does not support assume-unchanged or skip-worktree files.");
  const head = (await output(run, root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const indexTree = (await output(run, root, ["write-tree"])).trim();
  const branch = (await output(run, root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
  const ignored = await output(run, root, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ]);
  if (ignored)
    throw new Error("Ignored files are not captured. Parking cannot reclaim this checkout.");
  const index = await output(run, root, ["ls-files", "--stage", "-z"]);
  if (index.split("\0").some((line) => /^(120000|160000) /u.test(line)))
    throw new Error("Parking capture does not support symlinks or submodules.");
  const tracked = index.split("\0").filter(Boolean);
  if (tracked.length > 10_000) throw new Error("Parking capture supports at most 10,000 tracked files.");
  const workingFiles: WorktreeParkingManifest["files"] = [];
  const missingTrackedFiles: string[] = [];
  for (const line of tracked) {
    const path = line.slice(line.indexOf("\t") + 1);
    if (!safePath(path)) throw new Error("Parking capture refused an unsafe tracked path.");
    const info = await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info && (!info.isFile() || info.size > CARRY_MAX_FILE_BYTES))
      throw new Error("Parking capture does not support this tracked file's type or size.");
    if (info) {
      const actual = await parkingFileBytes(root, path);
      workingFiles.push({ path, sha256: hash(actual.bytes), mode: actual.mode, bytes: actual.bytes.length });
    } else missingTrackedFiles.push(path);
  }
  const untracked = (await output(run, root, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
    .sort();
  if (untracked.length > CARRY_MAX_UNTRACKED_FILES)
    throw new Error("Parking capture supports at most 500 untracked files.");
  const files: Array<[string, string, number]> = [];
  for (const path of untracked) {
    const file = await parkingFileBytes(root, path);
    files.push([path, hash(file.bytes), file.mode]);
  }
  const diff = await output(run, root, [
    "diff",
    "--binary",
    "--no-ext-diff",
    "--no-textconv",
    "HEAD",
    "--",
  ]);
  const status = await output(run, root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  return {
    head,
    indexTree,
    branch,
    untracked,
    fingerprint: hash(JSON.stringify([head, indexTree, branch, status, diff, files, workingFiles, missingTrackedFiles])),
    files,
    workingFiles, missingTrackedFiles,
  };
}

/** A Host-only first increment. No source deletion, restoration, expiry or session state writes. */
export async function captureWorktreeParking(input: {
  run: WorktreeGitRunner;
  bucket: string;
  metadata: GitWorktreeMetadata;
  workspaceIdentity: string;
}): Promise<WorktreeParkingCapture> {
  const run = parkingGitRunner(input.run);
  const root = await realpath(input.metadata.worktreePath);
  const before = await parkingCheckoutState(run, root);
  if (before.branch !== input.metadata.branch)
    throw new Error("The checkout's branch no longer matches its managed identity.");
  const captured = await captureUncommittedChanges(run, root, null);
  if (JSON.stringify([...captured.untracked].sort()) !== JSON.stringify(before.untracked))
    throw new Error("The checkout changed during capture.");
  const id = randomUUID();
  const parkingRoot = join(input.bucket, ".parking");
  await mkdir(parkingRoot, { recursive: true, mode: 0o700 });
  if ((await lstat(parkingRoot)).isSymbolicLink())
    throw new Error("Parking capture refused a linked recovery directory.");
  const directory = join(parkingRoot, id);
  await mkdir(directory, { mode: 0o700 });
  await mkdir(join(directory, "files"), { mode: 0o700 });
  const files: WorktreeParkingManifest["files"] = [];
  // Numeric filenames avoid interpreting captured paths inside the durable artifact store.
  for (const path of before.untracked) {
    const file = await parkingFileBytes(root, path);
    const expected = before.files[files.length];
    if (
      !expected ||
      expected[0] !== path ||
      expected[1] !== hash(file.bytes) ||
      expected[2] !== file.mode
    )
      throw new Error("An untracked file changed during capture.");
    await syncWrite(join(directory, "files", String(files.length)), file.bytes, file.mode);
    files.push({ path, sha256: hash(file.bytes), bytes: file.bytes.length, mode: file.mode });
  }
  await syncDirectory(join(directory, "files"));
  const commit = captured.stashCommit ?? before.head;
  const ref = `refs/orvlet/parking/${id}`;
  await output(run, root, ["update-ref", ref, commit, ""]);
  if (captured.stashCommit) {
    if (
      (await output(run, root, ["rev-parse", `${commit}^1`])).trim() !== before.head ||
      (await output(run, root, ["rev-parse", `${commit}^2^{tree}`])).trim() !== before.indexTree
    )
      throw new Error("The capture does not match the checkout's HEAD and index.");
    await output(run, root, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", commit, "--"]);
  } else {
    await output(run, root, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD", "--"]);
  }
  const after = await parkingCheckoutState(run, root);
  if (before.fingerprint !== after.fingerprint)
    throw new Error("The checkout changed during capture. Reclaim is refused.");
  const manifest = manifestSchema.parse({
    version: 1,
    recoveryId: id,
    createdAt: new Date().toISOString(),
    repoRoot: input.metadata.parentRepoRoot,
    worktreePath: root,
    workspaceIdentity: input.workspaceIdentity,
    parentProjectIdentity: input.metadata.parentProjectIdentity,
    taskId: input.metadata.taskId,
    branch: before.branch,
    head: before.head,
    indexTree: before.indexTree,
    recoveryCommit: commit,
    stashCommit: captured.stashCommit,
    ref,
    files,
    workingFiles: before.workingFiles, missingTrackedFiles: before.missingTrackedFiles,
    reclaimAllowed: false,
  });
  const temporary = join(directory, "manifest.tmp");
  await syncWrite(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
  // Verify all durable artifacts before publishing a completed manifest.
  await verifyWorktreeParkingCapture({
    run: input.run,
    directory,
    repoRoot: manifest.repoRoot,
    temporary: true,
  });
  const manifestPath = join(directory, "manifest.json");
  await rename(temporary, manifestPath);
  await syncDirectory(directory);
  await syncDirectory(parkingRoot);
  return { manifest, manifestPath, reclaimAllowed: false };
}

/** Runtime-validates artifacts after restart; never interprets a manifest as permission to reclaim. */
export async function verifyWorktreeParkingCapture(input: {
  run: WorktreeGitRunner;
  directory: string;
  repoRoot: string;
  temporary?: boolean;
}): Promise<WorktreeParkingManifest> {
  const manifest = manifestSchema.parse(
    JSON.parse(
      await readFile(
        join(input.directory, input.temporary ? "manifest.tmp" : "manifest.json"),
        "utf8",
      ),
    ),
  );
  if (
    manifest.repoRoot !== input.repoRoot ||
    manifest.ref !== `refs/orvlet/parking/${manifest.recoveryId}`
  )
    throw new Error("The recovery manifest does not match its repository or reference.");
  const run = parkingGitRunner(input.run);
  if (
    (
      await output(run, input.repoRoot, ["rev-parse", "--verify", `${manifest.ref}^{commit}`])
    ).trim() !== manifest.recoveryCommit
  )
    throw new Error("The pinned recovery reference changed.");
  if (manifest.stashCommit) {
    if (
      manifest.stashCommit !== manifest.recoveryCommit ||
      (await output(run, input.repoRoot, ["rev-parse", `${manifest.stashCommit}^1`])).trim() !==
        manifest.head ||
      (
        await output(run, input.repoRoot, ["rev-parse", `${manifest.stashCommit}^2^{tree}`])
      ).trim() !== manifest.indexTree
    )
      throw new Error("The recovery commit has unexpected parents.");
  } else if (
    manifest.recoveryCommit !== manifest.head ||
    (await output(run, input.repoRoot, ["rev-parse", `${manifest.head}^{tree}`])).trim() !==
      manifest.indexTree
  )
    throw new Error("The clean capture has an unexpected tree.");
  await output(run, input.repoRoot, [
    "fsck",
    "--strict",
    "--no-reflogs",
    "--no-dangling",
    manifest.recoveryCommit,
  ]);
  const paths = new Set<string>();
  for (const [index, file] of manifest.files.entries()) {
    if (!safePath(file.path) || paths.has(file.path))
      throw new Error("The recovery manifest contains unsafe or duplicate paths.");
    paths.add(file.path);
    const captured = await parkingFileBytes(await realpath(join(input.directory, "files")), String(index));
    if (
      hash(captured.bytes) !== file.sha256 ||
      captured.bytes.length !== file.bytes ||
      captured.mode !== file.mode
    )
      throw new Error("A copied recovery file failed verification.");
  }
  return manifest;
}
