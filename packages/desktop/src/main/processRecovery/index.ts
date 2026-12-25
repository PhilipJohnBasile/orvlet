// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Kernel audit-token (macOS) process recovery primitives for Main-owned helpers and engines
// (specs/process-lifecycle.md, row 3295).
export {
  auditTokenPid,
  createMacProcessAuditTokenHelperProvider,
  isProcessAuditToken,
  loadMacProcessAuditToken,
  PACKAGED_PROCESS_AUDIT_TOKEN_HELPER,
  resolvePackagedMacProcessAuditTokenHelper,
  type MacProcessAuditToken,
  type MaybePromise,
  type ProcessIdentityProvider,
} from "./macProcessAuditToken.js";
export {
  createBackendRecoveryLease,
  decodeBackendRecoveryRecord,
  loadPlatformProcessIdentity,
  readCurrentBootId,
  type BackendRecoveryLease,
  type BackendRecoveryLeaseOptions,
  type BackendRecoveryRecord,
  type RecordReadResult,
  type TrackBackendOptions,
} from "./backendRecoveryLease.js";

import {
  auditTokenPid,
  isProcessAuditToken,
  type ProcessIdentityProvider,
} from "./macProcessAuditToken.js";
import { loadPlatformProcessIdentity } from "./backendRecoveryLease.js";

/**
 * Verifies that `pid` currently carries `expectedToken` (kernel audit token on macOS or
 * boot-scoped `/proc/<pid>/stat` start-tick token on Linux), refusing recycled numeric PIDs.
 */
export async function verifyProcessIdentity(
  pid: number,
  expectedToken: string,
  provider?: ProcessIdentityProvider,
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAuditToken(expectedToken)) {
    return false;
  }
  if (auditTokenPid(expectedToken) !== pid) {
    return false;
  }
  try {
    const resolved = provider ?? (await loadPlatformProcessIdentity());
    return (await resolved.read(pid)) === expectedToken;
  } catch {
    return false;
  }
}
