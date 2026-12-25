// Snapshots of declared artifacts (specs/portable-sandbox-environments.md): taken from a live
// instance's work folder, approved by digest, restored with per-file and tree digest checks, and
// bounded by the manifest's retention.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxEnvManifest } from "./manifest.js";
import { SANDBOX_ENV_MAX_TREE_BYTES } from "./instance.js";
import {
  ensurePrivateFolder,
  newId,
  readJson,
  snapshotIdSchema,
  snapshotRecordSchema,
  writeJsonAtomic,
  type SnapshotRecord,
} from "./store.js";
import { containedPath, copyVerified, listTree, treeDigest, type TreeFile } from "./tree.js";

function snapshotsFolder(envFolder: string): string {
  return join(envFolder, "snapshots");
}

/** The declared artifacts present in `work` (missing ones are skipped), as one sorted list. */
export async function listArtifacts(work: string, manifest: SandboxEnvManifest): Promise<TreeFile[]> {
  const files: TreeFile[] = [];
  let budget = SANDBOX_ENV_MAX_TREE_BYTES;
  for (const artifact of manifest.artifacts) {
    // Never through a link a command planted in its work folder (listTree refuses links below).
    const resolved = await containedPath(work, artifact, `Artifact ${artifact}`);
    if (!resolved.info) continue;
    const listed = await listTree(resolved.path, budget, artifact);
    budget -= listed.reduce((sum, file) => sum + file.size, 0);
    files.push(...listed);
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Snapshot digest: the tree digest salted with the manifest digest it was taken under. */
export function snapshotDigest(files: readonly TreeFile[], manifestDigestValue: string): string {
  return treeDigest(files, `${manifestDigestValue}\n`);
}

export async function readSnapshots(envFolder: string): Promise<SnapshotRecord[]> {
  const folder = snapshotsFolder(envFolder);
  const entries = await readdir(folder).catch(() => [] as string[]);
  const records: SnapshotRecord[] = [];
  for (const entry of entries) {
    if (!snapshotIdSchema.safeParse(entry).success) continue;
    const record = await readJson(join(folder, entry, "snapshot.json"), snapshotRecordSchema, "snapshot");
    if (record) records.push(record);
  }
  return records.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
}

export async function latestApprovedSnapshot(envFolder: string): Promise<SnapshotRecord | undefined> {
  return (await readSnapshots(envFolder)).filter((record) => record.approvedAt !== null).at(-1);
}

/** Copies the declared artifacts into a new, unapproved snapshot and applies retention. */
export async function takeSnapshot(
  envFolder: string,
  work: string,
  manifest: SandboxEnvManifest,
  manifestDigestValue: string,
  lease: { epoch: number; instanceId: string },
  now: Date,
): Promise<SnapshotRecord> {
  const files = await listArtifacts(work, manifest);
  const id = newId("s-");
  const folder = join(snapshotsFolder(envFolder), id);
  await ensurePrivateFolder(folder);
  try {
    await copyVerified(work, join(folder, "files"), files);
    const record: SnapshotRecord = {
      id,
      manifestDigest: manifestDigestValue,
      leaseEpoch: lease.epoch,
      instanceId: lease.instanceId as SnapshotRecord["instanceId"],
      files,
      digest: snapshotDigest(files, manifestDigestValue),
      createdAt: now.toISOString(),
      approvedAt: null,
    };
    await writeJsonAtomic(join(folder, "snapshot.json"), record);
    await applyRetention(envFolder, manifest.sessionState.retainSnapshots);
    return record;
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

/** Keeps the newest `keep` snapshots, and always the newest approved one. */
async function applyRetention(envFolder: string, keep: number): Promise<void> {
  const records = await readSnapshots(envFolder);
  const latestApproved = records.filter((record) => record.approvedAt !== null).at(-1)?.id;
  const kept = new Set(records.slice(-keep).map((record) => record.id));
  if (latestApproved) kept.add(latestApproved);
  for (const record of records) {
    if (!kept.has(record.id)) await rm(join(snapshotsFolder(envFolder), record.id), { recursive: true, force: true });
  }
}

/** Marks a snapshot approved when the given digest is its digest. */
export async function approveSnapshotRecord(envFolder: string, id: string, digest: string, now: Date): Promise<SnapshotRecord> {
  if (!snapshotIdSchema.safeParse(id).success) throw new Error(`${id} is not a snapshot id.`);
  const path = join(snapshotsFolder(envFolder), id, "snapshot.json");
  const record = await readJson(path, snapshotRecordSchema, "snapshot");
  if (!record) throw new Error(`No snapshot ${id}.`);
  if (record.digest !== digest) throw new Error(`Approval required: repeat with --digest ${record.digest}. Nothing was changed.`);
  // The stored files must still match before the snapshot can be approved.
  const stored = await listTree(join(snapshotsFolder(envFolder), id, "files"), SANDBOX_ENV_MAX_TREE_BYTES).catch(() => [] as TreeFile[]);
  if (snapshotDigest(stored, record.manifestDigest) !== record.digest) throw new Error(`Snapshot ${id} no longer matches its digest.`);
  const approved = { ...record, approvedAt: now.toISOString() };
  await writeJsonAtomic(path, approved);
  return approved;
}

/**
 * Restores a snapshot's files into `work` (each copy digest-checked) and verifies the restored
 * declared artifacts produce the snapshot digest again. Returns that digest.
 */
export async function restoreSnapshot(envFolder: string, snapshot: SnapshotRecord, work: string, manifest: SandboxEnvManifest): Promise<string> {
  const source = join(snapshotsFolder(envFolder), snapshot.id, "files");
  await copyVerified(source, work, snapshot.files);
  const restored = snapshotDigest(await listArtifacts(work, manifest), snapshot.manifestDigest);
  if (restored !== snapshot.digest) {
    throw new Error("The restored artifacts do not match the snapshot digest (another declared artifact exists in the new instance).");
  }
  return restored;
}
