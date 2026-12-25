// Spec: specs/worktrees.md, "Verified non-destructive recovery".
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { WorktreeGitRunner } from "./worktreeCarry.js";
import { parkingGitRunner, verifyWorktreeParkingCapture, parkingFileBytes, parkingCheckoutState, type WorktreeParkingManifest } from "./worktreeParking.js";

const recordSchema = z.object({
  version: z.literal(1), recoveryId: z.string().uuid(), taskId: z.string().regex(/^recovery-[0-9a-f-]{36}$/u),
  phase: z.enum(["allocated", "restoring", "verified"]), targetPath: z.string().min(1).optional(), branch: z.string().min(1).optional(),
  setupAdmitted: z.boolean(),
}).strict();
export type WorktreeParkingRecoveryRecord = z.infer<typeof recordSchema>;

export async function readParkingRecoveryRecord(directory: string): Promise<WorktreeParkingRecoveryRecord | null> {
  try { return recordSchema.parse(JSON.parse(await readFile(join(directory, "recovery.json"), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export async function writeParkingRecoveryRecord(directory: string, record: WorktreeParkingRecoveryRecord): Promise<void> {
  const path = join(directory, `recovery-${randomUUID()}.tmp`);
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(`${JSON.stringify(recordSchema.parse(record), null, 2)}\n`); await file.sync(); }
  finally { await file.close(); }
  await rename(path, join(directory, "recovery.json"));
  if (process.platform !== "win32") {
    const dir = await open(directory, "r"); try { await dir.sync(); } finally { await dir.close(); }
  }
}

/** Restores only a new, empty checkout allocated by the owning worktree service. */
export async function restoreParkingContent(runInput: WorktreeGitRunner, directory: string, target: string, manifest: WorktreeParkingManifest): Promise<void> {
  const run = parkingGitRunner(runInput);
  if (manifest.stashCommit) await run(target, ["stash", "apply", "--index", manifest.stashCommit], { timeoutMs: 120_000 });
  for (const [index, file] of manifest.files.entries()) {
    const captured = await parkingFileBytes(await realpath(join(directory, "files")), String(index));
    // Creating parent directories one at a time refuses ancestor links or non-directories.
    const parts = file.path.split("/");
    let parent = target;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      const info = await lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Recovery refused an unsafe destination directory.");
    }
    const restored = await open(join(target, file.path), "wx", file.mode);
    try { await restored.writeFile(captured.bytes); await restored.chmod(file.mode); await restored.sync(); }
    finally { await restored.close(); }
  }
  // Git records executable bits, not all local permission bits. Restore captured regular-file modes.
  for (const file of manifest.workingFiles ?? []) {
    await parkingFileBytes(await realpath(target), file.path);
    const restored = await open(join(target, file.path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await restored.chmod(file.mode); await restored.sync(); } finally { await restored.close(); }
  }
  await verifyParkingContent(runInput, directory, target, manifest);
}

/** No writes, resets or retries: a modified or incomplete target is retained and refused. */
export async function verifyParkingContent(runInput: WorktreeGitRunner, directory: string, target: string, manifest: WorktreeParkingManifest): Promise<void> {
  await verifyWorktreeParkingCapture({ run: runInput, directory, repoRoot: manifest.repoRoot });
  const run = parkingGitRunner(runInput);
  if (!manifest.workingFiles || !manifest.missingTrackedFiles) throw new Error("This historical capture requires a new verified recovery copy before recovery.");
  const current = await parkingCheckoutState(run, await realpath(target));
  if (JSON.stringify(current.workingFiles) !== JSON.stringify(manifest.workingFiles) || JSON.stringify(current.missingTrackedFiles) !== JSON.stringify(manifest.missingTrackedFiles)) throw new Error(`The recovered tracked bytes or modes differ: ${target}. It was retained.`);
  const head = (await run(target, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
  const index = (await run(target, ["write-tree"])).stdout.trim();
  if (head !== manifest.head || index !== manifest.indexTree) throw new Error(`The recovered checkout changed or is incomplete: ${target}. It was retained.`);
  await run(target, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", manifest.recoveryCommit, "--"]);
  const names = (await run(target, ["ls-files", "--others", "--exclude-standard", "-z"])).stdout.split("\0").filter(Boolean).sort();
  if (JSON.stringify(names) !== JSON.stringify(manifest.files.map((file) => file.path).sort())) throw new Error(`The recovered checkout has different untracked files: ${target}. It was retained.`);
  const ignored = await run(target, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
  if (ignored.stdout) throw new Error(`The recovered checkout contains additional ignored data: ${target}. It was retained.`);
  for (const [index, file] of manifest.files.entries()) {
    const saved = await parkingFileBytes(await realpath(join(directory, "files")), String(index));
    const restored = await parkingFileBytes(await realpath(target), file.path);
    if (!saved.bytes.equals(restored.bytes) || restored.mode !== file.mode) throw new Error(`The recovered file differs: ${target}. It was retained.`);
  }
}
