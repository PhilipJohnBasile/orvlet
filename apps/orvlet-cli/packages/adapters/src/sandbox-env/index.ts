// Portable sandbox environments (specs/portable-sandbox-environments.md): manifests, approved
// snapshots, owner tasks and leases, contained runs and rehydration. The CLI (`orvlet sandbox env`)
// and the agent runtime (`SandboxEnv`) use this one implementation.
export {
  CHANGE_LOCK,
  SandboxEnvApprovalRequired,
  approveEnvironment,
  checkLease,
  checkOwner,
  createEnvironment,
  destroyEnvironment,
  ensureEnvironment,
  readApprovedManifest,
  readOwner,
  reconcileEffect,
  rehydrateEnvironment,
  requireApproval,
  requireRecords,
  resolveOwner,
  taskFromSession,
  updateEnvironment,
  type CreateResult,
  type EnsureAction,
  type EnsureResult,
  type OwnerRequest,
  type RehydrateResult,
  type SandboxEnvContext,
  type SandboxEnvSessionFacts,
  type SandboxEnvTask,
  type SandboxEnvTaskResolver,
} from "./lifecycle.js";
export { SANDBOX_ENV_MAX_TREE_BYTES, readOwnedMarker } from "./instance.js";
export { manifestDigest, parseSandboxEnvManifest, sha256Hex, type SandboxEnvManifest } from "./manifest.js";
export { describeLingering, type EnvironmentProcess } from "./processes.js";
export { runInEnvironment, type RunOptions, type RunOutcome, type RunStreams } from "./run.js";
export { readSnapshots } from "./snapshot.js";
export { approveSnapshot, snapshotEnvironment } from "./snapshot-ops.js";
export { envFolder, readJournal, sandboxEnvPaths, uncertainEffects, type OwnerRecord, type UncertainEffect } from "./store.js";
export { bundleDigest } from "./tree.js";
export { createNodeSandboxEnvPort, rootTaskId, type NodeSandboxEnvPortOptions, type SandboxEnvSessionLookup } from "./port.js";
