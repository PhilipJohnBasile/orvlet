import type { ChildProcess } from "node:child_process";
import { captureExitedRootDescendantsSnapshot } from "#src/process/processTreeSnapshot.js";
import {
  captureProcessGroupSnapshotAsync,
  createProcessTableLoader,
} from "#src/process/processTreeSnapshotAsync.js";
import {
  resolveCurrentOwnedIdentities,
  resolveCurrentOwnedIdentitiesAsync,
} from "#src/process/processTreeOwnership.js";
import {
  type ForceCleanupResult,
  reportUnverifiedProcesses,
  waitForProcessTreeTermination,
} from "#src/process/processTreeWaiter.js";
import type {
  ProcessIdentity,
  ProcessTreeOwnershipResolution,
  ProcessTreeTerminationResult,
  ProcessTreeTerminatorOptions,
  ProcessTreeTerminatorWaitOptions,
} from "#src/process/processTreeTypes.js";

export {
  captureProcessGroupSnapshot,
  captureExitedRootDescendantsSnapshot,
  captureProcessTreeSnapshot,
} from "#src/process/processTreeSnapshot.js";
export {
  captureExitedRootDescendantsSnapshotAsync,
  captureProcessGroupSnapshotAsync,
  captureProcessTreeSnapshotAsync,
  createProcessTableLoader,
  filterCurrentProcessIdentitiesAsync,
  readProcessTableAsync,
} from "#src/process/processTreeSnapshotAsync.js";
export type { ProcessTableLoader } from "#src/process/processTreeSnapshotAsync.js";
export type {
  ProcessIdentity,
  ProcessTableSource,
  ProcessTreeSnapshot,
  ProcessTreeTerminationResult,
  ProcessTreeTerminatorLogger,
  ProcessTreeTerminatorOptions,
  ProcessTreeTerminatorWaitOptions,
} from "#src/process/processTreeTypes.js";

const POSIX_TERMINATION_SIGNAL = "SIGTERM";
const POSIX_FORCE_SIGNAL = "SIGKILL";
const DEFAULT_FORCE_AFTER_MS = 2_000;

interface InternalProcessTreeTerminatorOptions extends ProcessTreeTerminatorOptions {
  /** Awaited terminations re-verify ownership for the force pass without blocking the event loop. */
  forceCleanupAsync?: boolean;
  /** True once the awaited termination has settled; the async force pass then signals nothing. */
  isForceCleanupCancelled?: () => boolean;
  knownIdentities?: readonly ProcessIdentity[];
  onForceCleanup?: (result: ForceCleanupResult) => void;
  onForceTimerScheduled?: (timer: ReturnType<typeof setTimeout>) => void;
  resolvedOwnership?: ProcessTreeOwnershipResolution;
}

export function shouldSpawnInDetachedProcessGroup(): boolean {
  return true;
}

function warn(options: ProcessTreeTerminatorOptions, message: string, ...args: unknown[]): void {
  options.log?.warn(options.traceId, message, ...args);
}

function getErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function isMissingProcessError(error: unknown): boolean {
  return getErrorCode(error) === "ESRCH";
}

function scheduleForceCleanup(
  callback: () => void,
  timeoutMs: number,
  keepTimerRef: boolean,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, Math.max(timeoutMs, 0));
  if (!keepTimerRef) {
    timer.unref();
  }
  return timer;
}

function killPid(
  pid: number,
  signal: NodeJS.Signals,
  options: ProcessTreeTerminatorOptions,
): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (!isMissingProcessError(error)) {
      warn(
        options,
        `sending runtime The process ends the signal failure pid=${pid} signal=${signal}:`,
        error,
      );
    }
    return false;
  }
}

function killPosixProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
  options: ProcessTreeTerminatorOptions,
): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (!isMissingProcessError(error)) {
      warn(
        options,
        `sending runtime The process group ends the signal failure pgid=${pid} signal=${signal}:`,
        error,
      );
    }
    return false;
  }
}

function signalForceCleanup(
  child: ChildProcess,
  { childStillOwned, currentIdentities }: ProcessTreeOwnershipResolution,
  options: ProcessTreeTerminatorOptions,
): ForceCleanupResult {
  const pid = child.pid!;
  const canSignalOwnedGroup =
    childStillOwned || currentIdentities.some((identity) => identity.processGroupId === pid);
  if (canSignalOwnedGroup) {
    killPosixProcessGroup(pid, POSIX_FORCE_SIGNAL, options);
  }
  for (const identity of currentIdentities.toReversed()) {
    if (identity.pid !== pid) {
      killPid(identity.pid, POSIX_FORCE_SIGNAL, options);
    }
  }
  if (!canSignalOwnedGroup) {
    const rootIdentity = currentIdentities.find((identity) => identity.pid === pid);
    if (rootIdentity) {
      killPid(rootIdentity.pid, POSIX_FORCE_SIGNAL, options);
    }
  }
  const hasVerifiedRoot = currentIdentities.some((identity) => identity.pid === pid);
  return {
    identities: currentIdentities,
    ...(childStillOwned && !hasVerifiedRoot ? { unverifiedRootPid: pid } : {}),
  };
}

function forceTerminatePosixProcessTree(
  child: ChildProcess,
  knownIdentities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
): ForceCleanupResult {
  return signalForceCleanup(
    child,
    resolveCurrentOwnedIdentities(child, knownIdentities, options, false),
    options,
  );
}

async function forceTerminatePosixProcessTreeAsync(
  child: ChildProcess,
  knownIdentities: readonly ProcessIdentity[],
  options: InternalProcessTreeTerminatorOptions,
): Promise<ForceCleanupResult | undefined> {
  const loadTable = createProcessTableLoader(options);
  if ((await loadTable()).length === 0) return { identities: [], verificationFailed: true };
  const ownership = await resolveCurrentOwnedIdentitiesAsync(
    child, knownIdentities, options, false, loadTable,
  );
  if (options.isForceCleanupCancelled?.()) {
    // The synchronous timer is cleared when the wait settles; do not signal after that either.
    return undefined;
  }
  return signalForceCleanup(child, ownership, options);
}

function terminatePosixProcessTree(
  child: ChildProcess,
  options: ProcessTreeTerminatorOptions,
): void {
  const pid = child.pid!;
  const internalOptions = options as InternalProcessTreeTerminatorOptions;
  const ownership =
    internalOptions.resolvedOwnership ??
    resolveCurrentOwnedIdentities(child, internalOptions.knownIdentities ?? [], options);
  const canSignalOwnedGroup =
    ownership.childStillOwned ||
    ownership.currentIdentities.some((identity) => identity.processGroupId === pid);
  const signaledProcessGroup = canSignalOwnedGroup
    ? killPosixProcessGroup(pid, POSIX_TERMINATION_SIGNAL, options)
    : false;

  // detached runtime/MCP The next generation is not root within the process group; only matched to the creation of the labels
  // Pre-living instant signals to the members, avoid delayed recycling and re-use with the PID The process is the old generation of wrongdoing.
  for (const identity of ownership.currentIdentities) {
    if (identity.pid !== pid) {
      killPid(identity.pid, POSIX_TERMINATION_SIGNAL, options);
    }
  }
  if (!signaledProcessGroup && ownership.childStillOwned) {
    killPid(pid, POSIX_TERMINATION_SIGNAL, options);
  }

  const forceTimer = scheduleForceCleanup(
    () => {
      if (internalOptions.forceCleanupAsync) {
        void forceTerminatePosixProcessTreeAsync(child, ownership.knownIdentities, internalOptions)
          .catch((error: unknown) => {
            // Safe on failure: an unreadable table signals nothing, as in the synchronous path.
            warn(options, "Process tree force cleanup could not verify ownership:", error);
            return { identities: [], verificationFailed: true } satisfies ForceCleanupResult;
          })
          .then((result) => {
            if (result) internalOptions.onForceCleanup?.(result);
          });
        return;
      }
      // Non-awaiting closure will not be injected in observation rebounds; compulsory recycling must first be performed independently,
      // cannot be done optional call The parameters, otherwise, will not be required to reverse the parameters when they are missing.
      const result = forceTerminatePosixProcessTree(child, ownership.knownIdentities, options);
      internalOptions.onForceCleanup?.(result);
    },
    options.forceAfterMs ?? DEFAULT_FORCE_AFTER_MS,
    Boolean(options.keepForceTimerRef),
  );
  internalOptions.onForceTimerScheduled?.(forceTimer);
}

export function terminateProcessTree(
  child: ChildProcess,
  options: ProcessTreeTerminatorOptions = {},
): void {
  if (child.pid == null) {
    // Test replacement or very early spawn The failure scenario may not be pid.
    // It is not possible to follow the process group/The process tree is down, but remains old child.kill() Closing the word.
    try {
      child.kill(POSIX_TERMINATION_SIGNAL);
    } catch (error) {
      warn(options, "sending runtime The process ends the signal failure pid=unknown:", error);
    }
    return;
  }

  terminatePosixProcessTree(child, options);
}

export async function terminateProcessTreeAndWait(
  child: ChildProcess,
  options: ProcessTreeTerminatorWaitOptions = {},
): Promise<ProcessTreeTerminationResult> {
  if (child.pid == null) return { remainingPids: [] };
  // One table for the whole first pass (group snapshot, root check, live capture, filter).
  const loadTable = createProcessTableLoader(options);
  const cleanupSnapshot =
    options.snapshot?.rootPid === child.pid
      ? options.snapshot
      : options.ownedProcessGroupId === child.pid
        ? await captureProcessGroupSnapshotAsync(options.ownedProcessGroupId, options, loadTable)
        : captureExitedRootDescendantsSnapshot(child.pid, options);
  const snapshotIdentities = cleanupSnapshot?.identities ?? [];
  const exitedWithoutSnapshot =
    snapshotIdentities.length === 0 && (child.exitCode !== null || child.signalCode !== null);
  if (exitedWithoutSnapshot && options.ownedProcessGroupId !== child.pid) return { remainingPids: [] };
  if ((await loadTable()).length === 0) {
    return reportUnverifiedProcesses(child, snapshotIdentities, options.ownedProcessGroupId);
  }
  if (exitedWithoutSnapshot) return reportUnverifiedProcesses(child, [], options.ownedProcessGroupId);
  const initialOwnership = await resolveCurrentOwnedIdentitiesAsync(
    child,
    snapshotIdentities,
    options,
    true,
    loadTable,
  );
  return await waitForProcessTreeTermination(
    child,
    options,
    initialOwnership,
    terminateProcessTree,
  );
}
