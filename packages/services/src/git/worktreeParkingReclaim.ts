// Spec: specs/worktrees.md, "Explicit Park and original-checkout restore".
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { WorktreeGitRunner } from "./worktreeCarry.js";
import { parkingGitRunner, verifyWorktreeParkingCapture, type WorktreeParkingManifest } from "./worktreeParking.js";
import { restoreParkingContent, verifyParkingContent } from "./worktreeParkingRecovery.js";

const journalSchema = z.object({ version: z.literal(1), recoveryId: z.string().uuid(), taskId: z.string().min(1),
  workspaceIdentity: z.string().min(1), path: z.string().min(1), branch: z.string().min(1), head: z.string().min(1),
  phase: z.enum(["reclaiming", "parked", "restoring", "restored", "retained"]), setupAdmitted: z.boolean() }).strict();
export type WorktreeParkingReclaimJournal = z.infer<typeof journalSchema>;
export async function readParkingReclaimJournal(directory: string): Promise<WorktreeParkingReclaimJournal | null> {
  try { return journalSchema.parse(JSON.parse(await readFile(join(directory, "parking.json"), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export async function writeParkingReclaimJournal(directory: string, journal: WorktreeParkingReclaimJournal): Promise<void> {
  const temp = join(directory, `parking-${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(journalSchema.parse(journal)) + "\n"); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, join(directory, "parking.json"));
  if (process.platform !== "win32") {
    const dir = await open(directory, "r"); try { await dir.sync(); } finally { await dir.close(); }
  }
}
/** Bounded observation only: no claim of universal OS admission or future-open exclusion. */
export async function assertNoExternalWorktreeUse(path: string): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("External-use observation is unavailable on this platform; checkout retained.");
  try {
    const result = await promisify(execFile)(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-nP", "-Fpc", "+D", path], { timeout: 15_000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
    if (result.stdout || result.stderr) throw new Error("External checkout use or uncertainty was observed; checkout retained.");
    throw new Error("External-use observation did not return an absence result; checkout retained.");
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown; killed?: boolean; signal?: unknown };
    if (failure.code === 1 && failure.stdout === "" && failure.stderr === "" && !failure.killed && !failure.signal) return;
    throw new Error("External checkout use could not be ruled out by the bounded observation; checkout retained.");
  }
}
function identity(manifest: WorktreeParkingManifest, journal: WorktreeParkingReclaimJournal) {
  if (journal.recoveryId !== manifest.recoveryId || journal.taskId !== manifest.taskId || journal.path !== manifest.worktreePath || journal.workspaceIdentity !== manifest.workspaceIdentity || journal.branch !== manifest.branch || journal.head !== manifest.head) throw new Error("The parking journal and capture identities differ; data retained.");
}
export async function reclaimParkingCheckout(input: { run: WorktreeGitRunner; directory: string; repoRoot: string; assertIdle(): Promise<void>; externalUse?: (path: string) => Promise<void> }): Promise<WorktreeParkingReclaimJournal> {
  const manifest = await verifyWorktreeParkingCapture(input);
  if (!manifest.workingFiles || !manifest.missingTrackedFiles) throw new Error("A complete current capture is required before reclaim.");
  if (await readParkingReclaimJournal(input.directory)) throw new Error("This parking transaction already exists; inspect retained state.");
  const run = parkingGitRunner(input.run);
  await input.assertIdle();
  await (input.externalUse ?? assertNoExternalWorktreeUse)(manifest.worktreePath);
  await verifyParkingContent(input.run, input.directory, manifest.worktreePath, manifest);
  const branch = (await run(manifest.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
  if (branch !== manifest.branch) throw new Error("The source branch changed; checkout retained.");
  let journal: WorktreeParkingReclaimJournal = { version: 1, recoveryId: manifest.recoveryId, taskId: manifest.taskId, path: manifest.worktreePath,
    workspaceIdentity: manifest.workspaceIdentity, branch: manifest.branch, head: manifest.head, phase: "reclaiming", setupAdmitted: false };
  let removalAttempted = false;
  try {
  await writeParkingReclaimJournal(input.directory, journal);
  await publishParkingPointer(input.directory, journal.path);
  // Admission remains held by the worktree owner. Repeat full state and activity checks after durable publication.
  await input.assertIdle();
  await (input.externalUse ?? assertNoExternalWorktreeUse)(manifest.worktreePath);
  await verifyParkingContent(input.run, input.directory, manifest.worktreePath, manifest);
  if ((await run(manifest.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() !== manifest.branch) throw new Error("The source branch changed; checkout retained.");
  removalAttempted = true;
  await run(input.repoRoot, ["worktree", "remove", "--force", "--", manifest.worktreePath], { timeoutMs: 120_000 });
  try { await lstat(manifest.worktreePath); throw new Error("The source path remains after reclaim; inspect retained state."); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if ((await run(input.repoRoot, ["rev-parse", "--verify", `refs/heads/${manifest.branch}^{commit}`])).stdout.trim() !== manifest.head) throw new Error("The retained branch changed; recovery copy retained.");
  journal = { ...journal, phase: "parked" };
  await writeParkingReclaimJournal(input.directory, journal);
  return journal;
  } catch (error) {
    if (!removalAttempted) {
      try { await writeParkingReclaimJournal(input.directory, { ...journal, phase: "retained" }); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], "Parking failed and retained-state publication also failed. Source and recovery data were retained; inspect the journal."); }
    }
    throw error;
  }
}
export async function restoreParkedCheckout(input: { run: WorktreeGitRunner; directory: string; repoRoot: string; assertIdle(): Promise<void> }): Promise<WorktreeParkingReclaimJournal> {
  const manifest = await verifyWorktreeParkingCapture(input);
  let journal = await readParkingReclaimJournal(input.directory);
  if (!journal) throw new Error("This recovery copy has no Park transaction.");
  identity(manifest, journal);
  const run = parkingGitRunner(input.run);
  await input.assertIdle();
  const present = await pathPresent(journal.path);
  if (journal.phase === "reclaiming" && present) {
    const path = journal.path;
    // Park stopped before Git removed the checkout (a crash or a failed removal). Keep the checkout only
    // when it still matches the capture exactly; anything else is retained for inspection.
    await verifyParkingContent(input.run, input.directory, journal.path, manifest).catch((error: unknown) => {
      throw new Error(`Park was interrupted and the remaining checkout differs from its capture, so it was retained. Inspect ${path}; after moving it away, Restore recreates it from the capture.`, { cause: error });
    });
    if ((await run(journal.path, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() !== journal.branch) throw new Error("The original branch identity changed; checkout retained.");
    journal = { ...journal, phase: "retained" };
    await writeParkingReclaimJournal(input.directory, journal);
    return journal;
  }
  if (journal.phase === "restored" || journal.phase === "restoring" && present) {
    // A crash cannot apply the stash twice. Only an already complete, unchanged target may finish, or a
    // checkout Git created that is still exactly at its branch head with nothing applied yet.
    if ((await run(journal.path, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim() !== journal.branch) throw new Error("The original branch identity changed; checkout retained.");
    try { await verifyParkingContent(input.run, input.directory, journal.path, manifest); }
    catch (error) {
      if (journal.phase !== "restoring" || !await untouchedCheckout(run, journal.path, manifest.head)) throw error;
      await restoreParkingContent(input.run, input.directory, journal.path, manifest);
    }
  } else if (journal.phase === "parked" || journal.phase === "reclaiming" || journal.phase === "restoring") {
    if (present) throw new Error("The original checkout path is occupied; data retained.");
    if ((await run(input.repoRoot, ["rev-parse", "--verify", `refs/heads/${journal.branch}^{commit}`])).stdout.trim() !== journal.head) throw new Error("The original branch moved; recovery data retained.");
    journal = { ...journal, phase: "restoring" };
    await writeParkingReclaimJournal(input.directory, journal);
    // An interrupted removal or creation can leave Git's registration of the now-missing path; clear only that entry.
    if (await registeredMissing(run, input.repoRoot, journal.path)) await run(input.repoRoot, ["worktree", "remove", "--force", "--", journal.path], { timeoutMs: 120_000 });
    await run(input.repoRoot, ["worktree", "add", "--", journal.path, journal.branch], { timeoutMs: 120_000 });
    await restoreParkingContent(input.run, input.directory, journal.path, manifest);
  } else {
    throw new Error("This Park transaction was already retained; its checkout was never removed.");
  }
  journal = { ...journal, phase: "restored" };
  await writeParkingReclaimJournal(input.directory, journal);
  return journal;
}

async function pathPresent(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
/** Exactly what `git worktree add` produced: branch head, no staged, unstaged, untracked or ignored entries. */
async function untouchedCheckout(run: WorktreeGitRunner, path: string, head: string): Promise<boolean> {
  if ((await run(path, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim() !== head) return false;
  const status = await run(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
  return status.stdout === "";
}
async function registeredMissing(run: WorktreeGitRunner, repoRoot: string, path: string): Promise<boolean> {
  const listed = (await run(repoRoot, ["worktree", "list", "--porcelain", "-z"])).stdout.split("\0");
  return listed.includes(`worktree ${path}`) && !await pathPresent(path);
}

/** A retained pointer outside the reclaimed checkout names the existing authoritative journal. */
export async function assertPathNotParked(path: string): Promise<void> {
  let current = path;
  for (let depth = 0; depth < 64 && dirname(current) !== current; depth += 1, current = dirname(current)) {
    const pointer = join(dirname(current), `.${basename(current)}.orvlet-parking.json`);
    let record: { directory: string };
    try {
      const bytes = await readFile(pointer, "utf8");
      if (bytes.length > 8192) throw new Error("Parking pointer is invalid.");
      record = z.object({ directory: z.string().min(1) }).strict().parse(JSON.parse(bytes));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const journal = await readParkingReclaimJournal(record.directory);
    if (!journal || journal.path !== current || journal.phase !== "restored" && journal.phase !== "retained") throw new Error("The checkout is parked or restoration is incomplete. Restore it through its worktree owner before use.");
  }
}
async function publishParkingPointer(directory: string, path: string): Promise<void> {
  const pointer = join(dirname(path), `.${basename(path)}.orvlet-parking.json`);
  const temporary = `${pointer}-${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify({ directory }) + "\n"); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, pointer);
  if (process.platform !== "win32") {
    const parent = await open(dirname(path), "r"); try { await parent.sync(); } finally { await parent.close(); }
  }
}
