// Owner, lease and instance lifecycle of portable sandbox environments
// (specs/portable-sandbox-environments.md): approve, create (or reuse warm), ensure (the agent
// runtime's create-or-rehydrate), update, destroy, rehydrate and reconcile. Every change runs under
// the environment's lock and fails closed before it creates anything. Owners are Local Host tasks,
// resolved on every call through the context's task resolver.
import { mkdir, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { manifestDigest, parseSandboxEnvManifest, setupChanged, type SandboxEnvManifest } from "./manifest.js";
import {
  buildInstance,
  checkWorkPaths,
  clearCaches,
  installInputs,
  instanceLayout,
  preflightInputs,
  readOwnedMarker,
  removeOwnedInstance,
} from "./instance.js";
import { requireInstanceUnused } from "./processes.js";
import { latestApprovedSnapshot, restoreSnapshot } from "./snapshot.js";
import {
  appendJournal,
  approvedManifestSchema,
  envFolder,
  instanceFolder,
  liveRunPid,
  newId,
  ownerRecordSchema,
  readJournal,
  readJson,
  uncertainEffects,
  withEnvLock,
  writeJsonAtomic,
  type ApprovedManifest,
  type OwnerRecord,
  type SandboxEnvPaths,
  type UncertainEffect,
} from "./store.js";

/** A Local Host task that may own environments. */
export interface SandboxEnvTask {
  id: string;
  /** `workspaceIdentity?.trim() || workspacePath` of the task. */
  workspaceIdentity: string;
}

/**
 * Resolves a task id to a root, unarchived Local Host task, or throws a refusal ending in
 * "Nothing was changed." (see {@link taskFromSession}).
 */
export type SandboxEnvTaskResolver = (taskId: string) => Promise<SandboxEnvTask>;

export interface SandboxEnvContext {
  env: NodeJS.ProcessEnv;
  paths: SandboxEnvPaths;
  uid: number | null;
  now: () => Date;
  tasks: SandboxEnvTaskResolver;
}

export interface OwnerRequest {
  taskId: string;
  /** Optional; when given it must equal the task's own workspace identity. */
  workspaceIdentity?: string;
}

/** The fields of a stored session that decide whether it is a task that may own environments. */
export interface SandboxEnvSessionFacts {
  id: string;
  parentID?: string | null;
  directory: string;
  workspaceID?: string | null;
  time: { archived?: number | null };
}

/** Applies the owner-task rules to a session read from the Local Host's session store. */
export function taskFromSession(taskId: string, session: SandboxEnvSessionFacts | null | undefined): SandboxEnvTask {
  if (!session || session.id !== taskId) throw new Error(`No Local Host task with the id ${taskId}. Nothing was changed.`);
  if (session.parentID) throw new Error(`${taskId} is a subagent session of ${session.parentID}; name its task. Nothing was changed.`);
  if (session.time.archived !== undefined && session.time.archived !== null) throw new Error(`Task ${taskId} is archived. Nothing was changed.`);
  return { id: session.id, workspaceIdentity: session.workspaceID?.trim() || session.directory };
}

/** The resolved owner of a request: a real task and its own workspace identity. */
export async function resolveOwner(context: SandboxEnvContext, request: OwnerRequest): Promise<SandboxEnvTask> {
  const task = await context.tasks(request.taskId);
  const given = request.workspaceIdentity?.trim();
  if (given && given !== task.workspaceIdentity) {
    throw new Error(`Task ${task.id} belongs to the workspace ${task.workspaceIdentity}, not ${given}. Nothing was changed.`);
  }
  return task;
}

export class SandboxEnvApprovalRequired extends Error {
  constructor(readonly digest: string, what: string) {
    super(`Approval required: review the ${what} and repeat with --approve ${digest}. Nothing was changed.`);
  }
}

export const CHANGE_LOCK = "change.lock";

export function requireApproval(context: SandboxEnvContext, expected: string, given: string | undefined, what: string): void {
  if (context.env.ORVLET_COMMAND_SANDBOX) {
    throw new Error("Approvals cannot be given from inside a sandboxed command. Nothing was changed.");
  }
  if (given !== expected) throw new SandboxEnvApprovalRequired(expected, what);
}

export async function readOwner(context: SandboxEnvContext, name: string): Promise<OwnerRecord | undefined> {
  return readJson(join(envFolder(context.paths, name), "owner.json"), ownerRecordSchema, "owner");
}

export async function readApprovedManifest(context: SandboxEnvContext, name: string): Promise<ApprovedManifest | undefined> {
  return readJson(join(envFolder(context.paths, name), "manifest.json"), approvedManifestSchema, "manifest");
}

export async function requireRecords(context: SandboxEnvContext, name: string): Promise<{ owner: OwnerRecord; approved: ApprovedManifest }> {
  const owner = await readOwner(context, name);
  const approved = await readApprovedManifest(context, name);
  if (!owner || !approved) throw new Error(`No sandbox environment named "${name}".`);
  if (owner.uid !== null && context.uid !== null && owner.uid !== context.uid) {
    throw new Error(`Sandbox environment "${name}" belongs to another user.`);
  }
  return { owner, approved };
}

/**
 * The recorded owner must be the resolved task. A record from before tasks were bound has no
 * workspace identity; it matches the task with exactly its id (see {@link bindLegacyOwner}).
 */
export function checkOwner(owner: OwnerRecord, task: SandboxEnvTask, verb = "changed"): void {
  const recorded = owner.owner.workspaceIdentity;
  if (owner.owner.taskId !== task.id || (recorded !== null && recorded !== task.workspaceIdentity)) {
    throw new Error(`Sandbox environment "${owner.name}" belongs to another task or workspace. Nothing was ${verb}.`);
  }
}

/** Records the task's workspace identity in a legacy owner record; returns the record in force. */
async function bindLegacyOwner(folder: string, owner: OwnerRecord, task: SandboxEnvTask): Promise<OwnerRecord> {
  if (owner.owner.workspaceIdentity !== null) return owner;
  const bound: OwnerRecord = { ...owner, owner: { taskId: task.id, workspaceIdentity: task.workspaceIdentity } };
  await writeJsonAtomic(join(folder, "owner.json"), bound);
  return bound;
}

export function checkLease(owner: OwnerRecord, leaseId: string): void {
  if (owner.lease.id !== leaseId) {
    throw new Error(`Lease ${leaseId} is stale; the current lease of "${owner.name}" is epoch ${owner.lease.epoch}. Nothing was run.`);
  }
  if (owner.instanceState === "approved") throw new Error(`"${owner.name}" is approved but was never created. Nothing was run.`);
  if (owner.instanceState !== "live") throw new Error(`The instance of "${owner.name}" was destroyed; rehydrate it first.`);
}

async function readManifestFile(path: string): Promise<SandboxEnvManifest> {
  return parseSandboxEnvManifest(await readFile(path, "utf8"));
}

export interface CreateResult {
  name: string;
  warm: boolean;
  owner: OwnerRecord;
  digest: string;
  instancePath: string;
}

/** Creates an environment, or reuses its live instance when the approved manifest is unchanged. */
export async function createEnvironment(
  context: SandboxEnvContext,
  manifestPath: string,
  request: OwnerRequest & { approve?: string },
): Promise<CreateResult> {
  const manifest = await readManifestFile(manifestPath);
  const digest = manifestDigest(manifest);
  requireApproval(context, digest, request.approve, "manifest");
  const task = await resolveOwner(context, request);
  const folder = envFolder(context.paths, manifest.name);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const existing = await readOwner(context, manifest.name);
    if (existing) {
      const records = await requireRecords(context, manifest.name);
      checkOwner(records.owner, task);
      const owner = await bindLegacyOwner(folder, records.owner, task);
      if (records.approved.digest !== digest) throw new Error(`"${manifest.name}" exists with another manifest; use update. Nothing was changed.`);
      if (owner.instanceState === "approved") {
        const created = await createInstanceLocked(context, folder, owner, records.approved.manifest);
        return { name: manifest.name, warm: false, owner: created.owner, digest, instancePath: created.instancePath };
      }
      const live = await readOwnedMarker(context.paths, manifest.name, owner.lease.instanceId);
      if (owner.instanceState !== "live" || live.state !== "live") {
        throw new Error(`The instance of "${manifest.name}" is gone; use rehydrate. Nothing was changed.`);
      }
      return { name: manifest.name, warm: true, owner, digest, instancePath: live.layout.root };
    }
    const preflight = await preflightInputs(manifest, context.env);
    const at = context.now().toISOString();
    const owner: OwnerRecord = {
      version: 1,
      name: manifest.name,
      owner: { taskId: task.id, workspaceIdentity: task.workspaceIdentity },
      uid: context.uid,
      lease: { id: newId("l-"), epoch: 1, instanceId: newId("i-"), createdAt: at },
      instanceState: "live",
    };
    const layout = await buildInstance(
      context.paths,
      manifest,
      { name: manifest.name, instanceId: owner.lease.instanceId, leaseId: owner.lease.id, epoch: 1 },
      preflight,
    );
    try {
      await writeJsonAtomic(join(folder, "manifest.json"), { digest, manifest, approvedAt: at } satisfies ApprovedManifest);
      await writeJsonAtomic(join(folder, "owner.json"), owner);
    } catch (error) {
      await removeOwnedInstance(context.paths, manifest.name, owner.lease.instanceId).catch(() => undefined);
      throw error;
    }
    return { name: manifest.name, warm: false, owner, digest, instancePath: layout.root };
  });
}

/**
 * Approves a manifest for a task without creating anything: the task's agent creates the instance
 * on its first use ({@link ensureEnvironment}).
 */
export async function approveEnvironment(
  context: SandboxEnvContext,
  manifestPath: string,
  request: OwnerRequest & { approve?: string },
): Promise<{ name: string; digest: string; owner: OwnerRecord }> {
  const manifest = await readManifestFile(manifestPath);
  const digest = manifestDigest(manifest);
  requireApproval(context, digest, request.approve, "manifest");
  const task = await resolveOwner(context, request);
  // Mounts must exist and pins must match now, so a broken approval is refused up front.
  await preflightInputs(manifest, context.env);
  const folder = envFolder(context.paths, manifest.name);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const existing = await readOwner(context, manifest.name);
    let owner: OwnerRecord;
    if (existing) {
      const { owner: recorded } = await requireRecords(context, manifest.name);
      checkOwner(recorded, task);
      if (recorded.instanceState !== "approved") {
        throw new Error(`"${manifest.name}" already exists; use update. Nothing was changed.`);
      }
      owner = { ...recorded, owner: { taskId: task.id, workspaceIdentity: task.workspaceIdentity } };
    } else {
      owner = {
        version: 1,
        name: manifest.name,
        owner: { taskId: task.id, workspaceIdentity: task.workspaceIdentity },
        uid: context.uid,
        lease: { id: newId("l-"), epoch: 0, instanceId: newId("i-"), createdAt: context.now().toISOString() },
        instanceState: "approved",
      };
    }
    await writeJsonAtomic(join(folder, "manifest.json"), { digest, manifest, approvedAt: context.now().toISOString() } satisfies ApprovedManifest);
    await writeJsonAtomic(join(folder, "owner.json"), owner);
    return { name: manifest.name, digest, owner };
  });
}

/** Builds the first instance of an approved, never-created environment (lease epoch + 1). */
async function createInstanceLocked(
  context: SandboxEnvContext,
  folder: string,
  owner: OwnerRecord,
  manifest: SandboxEnvManifest,
): Promise<{ owner: OwnerRecord; instancePath: string }> {
  const preflight = await preflightInputs(manifest, context.env);
  const lease: OwnerRecord["lease"] = { id: newId("l-"), epoch: owner.lease.epoch + 1, instanceId: newId("i-"), createdAt: context.now().toISOString() };
  const layout = await buildInstance(context.paths, manifest, { name: owner.name, instanceId: lease.instanceId, leaseId: lease.id, epoch: lease.epoch }, preflight);
  const next: OwnerRecord = { ...owner, lease, instanceState: "live" };
  try {
    await writeJsonAtomic(join(folder, "owner.json"), next);
  } catch (error) {
    await removeOwnedInstance(context.paths, owner.name, lease.instanceId).catch(() => undefined);
    throw error;
  }
  return { owner: next, instancePath: layout.root };
}

/** Replaces the approved manifest; a setup change clears caches and reinstalls inputs. */
export async function updateEnvironment(
  context: SandboxEnvContext,
  manifestPath: string,
  request: OwnerRequest & { approve?: string; lease: string },
): Promise<{ digest: string; setupChanged: boolean; clearedCaches: string[] }> {
  const manifest = await readManifestFile(manifestPath);
  const digest = manifestDigest(manifest);
  requireApproval(context, digest, request.approve, "manifest");
  const folder = envFolder(context.paths, manifest.name);
  const task = await resolveOwner(context, request);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const records = await requireRecords(context, manifest.name);
    checkOwner(records.owner, task);
    const { approved } = records;
    const owner = await bindLegacyOwner(folder, records.owner, task);
    checkLease(owner, request.lease);
    if (await liveRunPid(folder)) throw new Error("A command is running in this environment. Nothing was changed.");
    const preflight = await preflightInputs(manifest, context.env);
    const live = await readOwnedMarker(context.paths, manifest.name, owner.lease.instanceId);
    if (live.state !== "live") throw new Error(`The instance of "${manifest.name}" is gone; use rehydrate.`);
    // Another process working in the instance folder could change it during the checks.
    await requireInstanceUnused({ instanceRoot: live.layout.root, uid: context.uid, verb: "changed" });
    const changed = setupChanged(approved.manifest, manifest);
    let cleared: string[] = [];
    if (changed) {
      // A command may have planted links in its work folder; refuse before changing anything.
      await checkWorkPaths(live.layout, approved.manifest, manifest);
      cleared = await clearCaches(live.layout, approved.manifest);
      await installInputs(live.layout, manifest);
    }
    await rm(live.layout.mounts, { recursive: true, force: true });
    await mkdir(live.layout.mounts, { mode: 0o700 });
    for (const mount of manifest.mounts) await symlink(preflight.mounts.get(mount.name)!, join(live.layout.mounts, mount.name));
    await writeJsonAtomic(join(folder, "manifest.json"), { digest, manifest, approvedAt: context.now().toISOString() });
    return { digest, setupChanged: changed, clearedCaches: cleared };
  });
}

/**
 * Removes only the current owned instance; keeps owner, snapshots and journal. Processes a run
 * started were already ended by its containment anchor; destroy refuses while another process
 * uses the instance folder.
 */
export async function destroyEnvironment(context: SandboxEnvContext, name: string, lease: string): Promise<{ removed: boolean; instancePath: string }> {
  const folder = envFolder(context.paths, name);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const { owner } = await requireRecords(context, name);
    checkLease(owner, lease);
    const running = await liveRunPid(folder);
    if (running) throw new Error(`A command is running in this environment (process ${running}). Nothing was removed.`);
    const instancePath = instanceFolder(context.paths, owner.lease.instanceId);
    await requireInstanceUnused({ instanceRoot: instancePath, uid: context.uid, verb: "removed" });
    const removed = await removeOwnedInstance(context.paths, name, owner.lease.instanceId);
    await writeJsonAtomic(join(folder, "owner.json"), { ...owner, instanceState: "destroyed" } satisfies OwnerRecord);
    return { removed, instancePath };
  });
}

export interface RehydrateResult {
  owner: OwnerRecord;
  previousLease: OwnerRecord["lease"];
  snapshotId: string;
  outputDigest: string;
  uncertain: UncertainEffect[];
  instancePath: string;
}

/** Restores the latest approved snapshot into a new instance bound to a new lease. */
export async function rehydrateEnvironment(context: SandboxEnvContext, name: string, request: OwnerRequest): Promise<RehydrateResult> {
  const folder = envFolder(context.paths, name);
  const task = await resolveOwner(context, request);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const records = await requireRecords(context, name);
    checkOwner(records.owner, task);
    const owner = await bindLegacyOwner(folder, records.owner, task);
    if (owner.instanceState === "approved") throw new Error(`"${name}" was never created; use create. Nothing was changed.`);
    if (await liveRunPid(folder)) throw new Error("A command is still running in this environment. Nothing was changed.");
    const current = await readOwnedMarker(context.paths, name, owner.lease.instanceId);
    if (current.state === "foreign") throw new Error(`Refusing to rehydrate: ${current.reason}. Nothing was changed.`);
    if (current.state === "live") throw new Error(`The instance of "${name}" still exists; destroy it first. Nothing was changed.`);
    return rehydrateLocked(context, folder, name, owner, records.approved);
  });
}

/** Rehydration once owner, run lock and the old instance were checked (under the lock). */
async function rehydrateLocked(context: SandboxEnvContext, folder: string, name: string, owner: OwnerRecord, approved: ApprovedManifest): Promise<RehydrateResult> {
  const snapshot = await latestApprovedSnapshot(folder);
  if (!snapshot) throw new Error(`"${name}" has no approved snapshot. Nothing was changed.`);
  if (snapshot.manifestDigest !== approved.digest) {
    throw new Error(`The latest approved snapshot was taken under another manifest (${snapshot.manifestDigest.slice(0, 12)}). Nothing was changed.`);
  }
  const preflight = await preflightInputs(approved.manifest, context.env);
  const uncertain = uncertainEffects(await readJournal(folder));
  const lease: OwnerRecord["lease"] = {
    id: newId("l-"),
    epoch: owner.lease.epoch + 1,
    instanceId: newId("i-"),
    createdAt: context.now().toISOString(),
  };
  const layout = await buildInstance(
    context.paths,
    approved.manifest,
    { name, instanceId: lease.instanceId, leaseId: lease.id, epoch: lease.epoch },
    preflight,
  );
  let outputDigest: string;
  try {
    outputDigest = await restoreSnapshot(folder, snapshot, instanceLayout(layout.root).work, approved.manifest);
    const next: OwnerRecord = { ...owner, lease, instanceState: "live" };
    await writeJsonAtomic(join(folder, "owner.json"), next);
    return { owner: next, previousLease: owner.lease, snapshotId: snapshot.id, outputDigest, uncertain, instancePath: layout.root };
  } catch (error) {
    await removeOwnedInstance(context.paths, name, lease.instanceId).catch(() => undefined);
    throw error;
  }
}

export type EnsureAction = "created" | "warm" | "rehydrated";

export interface EnsureResult {
  action: EnsureAction;
  owner: OwnerRecord;
  instancePath: string;
  /** After a rehydration: effects whose outcome is unknown (listed, never re-run). */
  uncertain: UncertainEffect[];
}

/**
 * The agent runtime's entry (specs/portable-sandbox-environments.md, "Agent tasks"): creates the
 * instance of an approved environment, reuses a live one, or rehydrates a lost or destroyed one
 * into a new instance under the same owner at the next lease epoch. Never approves anything.
 */
export async function ensureEnvironment(context: SandboxEnvContext, name: string, request: OwnerRequest): Promise<EnsureResult> {
  const folder = envFolder(context.paths, name);
  const task = await resolveOwner(context, request);
  return withEnvLock(folder, CHANGE_LOCK, async () => {
    const records = await requireRecords(context, name);
    checkOwner(records.owner, task, "run");
    const owner = await bindLegacyOwner(folder, records.owner, task);
    if (owner.instanceState === "approved") {
      const created = await createInstanceLocked(context, folder, owner, records.approved.manifest);
      return { action: "created", owner: created.owner, instancePath: created.instancePath, uncertain: [] };
    }
    const current = await readOwnedMarker(context.paths, name, owner.lease.instanceId);
    if (current.state === "foreign") throw new Error(`Refusing to use "${name}": ${current.reason}. Nothing was run.`);
    if (current.state === "live" && owner.instanceState === "live") {
      return { action: "warm", owner, instancePath: current.layout.root, uncertain: [] };
    }
    if (current.state === "live") throw new Error(`The instance of "${name}" was recorded as destroyed but its folder exists. Nothing was run.`);
    if (await liveRunPid(folder)) throw new Error("A command is still running in this environment. Nothing was run.");
    const result = await rehydrateLocked(context, folder, name, owner, records.approved);
    return { action: "rehydrated", owner: result.owner, instancePath: result.instancePath, uncertain: result.uncertain };
  });
}

/** Records the user's decision about an uncertain effect. Never runs anything. */
export async function reconcileEffect(
  context: SandboxEnvContext,
  name: string,
  request: OwnerRequest & { effectId: string; outcome: "applied" | "not-applied" },
): Promise<void> {
  const folder = envFolder(context.paths, name);
  const task = await resolveOwner(context, request);
  await withEnvLock(folder, CHANGE_LOCK, async () => {
    const { owner } = await requireRecords(context, name);
    checkOwner(owner, task);
    await bindLegacyOwner(folder, owner, task);
    const uncertain = uncertainEffects(await readJournal(folder));
    if (!uncertain.some((effect) => effect.effectId === request.effectId)) {
      throw new Error(`${request.effectId} is not an uncertain effect of "${name}".`);
    }
    await appendJournal(folder, { kind: "reconciled", effectId: request.effectId, outcome: request.outcome, at: context.now().toISOString() });
  });
}
