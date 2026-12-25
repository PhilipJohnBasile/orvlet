// Snapshot commands under the environment lock (specs/portable-sandbox-environments.md).
import { CHANGE_LOCK, checkLease, requireApproval, requireRecords, type SandboxEnvContext } from "./lifecycle.js";
import { readOwnedMarker } from "./instance.js";
import { requireInstanceUnused } from "./processes.js";
import { approveSnapshotRecord, takeSnapshot } from "./snapshot.js";
import { envFolder, liveRunPid, withEnvLock, type SnapshotRecord } from "./store.js";

export async function snapshotEnvironment(context: SandboxEnvContext, name: string, lease: string): Promise<SnapshotRecord> {
  const folder = envFolder(context.paths, name);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const { owner, approved } = await requireRecords(context, name);
    checkLease(owner, lease);
    if (await liveRunPid(folder)) throw new Error("A command is running in this environment; snapshot after it ends.");
    const live = await readOwnedMarker(context.paths, name, owner.lease.instanceId);
    if (live.state !== "live") throw new Error(`The instance of "${name}" is not available (${live.state}).`);
    // A detached process could still change the artifacts while they are copied.
    await requireInstanceUnused({ instanceRoot: live.layout.root, uid: context.uid, verb: "captured" });
    return takeSnapshot(folder, live.layout.work, approved.manifest, approved.digest, owner.lease, context.now());
  });
}

export async function approveSnapshot(context: SandboxEnvContext, name: string, id: string, digest: string | undefined): Promise<SnapshotRecord> {
  const folder = envFolder(context.paths, name);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    await requireRecords(context, name);
    // The digest itself is checked against the record below; only the sandbox check applies here.
    requireApproval(context, digest ?? "", digest, "snapshot");
    if (!digest) throw new Error("Approval required: repeat with --digest <snapshot digest>. Nothing was changed.");
    return approveSnapshotRecord(folder, id, digest, context.now());
  });
}
