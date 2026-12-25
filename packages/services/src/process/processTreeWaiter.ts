import type { ChildProcess } from "node:child_process";
import type {
  ProcessIdentity,
  ProcessTreeOwnershipResolution,
  ProcessTreeTerminationResult,
  ProcessTreeTerminatorOptions,
  ProcessTreeTerminatorWaitOptions,
} from "#src/process/processTreeTypes.js";

const DEFAULT_FORCE_AFTER_MS = 2_000;
const DEFAULT_WAIT_AFTER_FORCE_MS = 250;

interface WaitInternalOptions extends ProcessTreeTerminatorWaitOptions {
  forceCleanupAsync?: boolean;
  isForceCleanupCancelled?: () => boolean;
  knownIdentities?: readonly ProcessIdentity[];
  onForceCleanup?: (result: ForceCleanupResult) => void;
  onForceTimerScheduled?: (timer: ReturnType<typeof setTimeout>) => void;
  resolvedOwnership?: ProcessTreeOwnershipResolution;
}

export interface ForceCleanupResult {
  verificationFailed?: true;
  identities: ProcessIdentity[];
  unverifiedRootPid?: number;
}

type TerminateProcessTree = (child: ChildProcess, options: ProcessTreeTerminatorOptions) => void;

function warn(options: ProcessTreeTerminatorWaitOptions, message: string): void {
  options.log?.warn(options.traceId, message);
}

function debug(
  options: ProcessTreeTerminatorWaitOptions,
  message: string,
  context?: Record<string, unknown>,
): void {
  options.log?.debug?.(options.traceId, message, context);
}

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Lack of permission to probe a PID does not imply that the process exited.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function reportUnverifiedProcesses(
  child: ChildProcess,
  identities: readonly ProcessIdentity[],
  ownedGroup?: number,
): ProcessTreeTerminationResult {
  // Observation only. A stale PID can never authorize a signal.
  const live = new Set<number>();
  if (child.pid != null && !hasChildExited(child) && isPidAlive(child.pid)) live.add(child.pid);
  for (const { pid } of identities) {
    if (pid !== child.pid && isPidAlive(pid)) live.add(pid);
  }
  if (live.size === 0 && process.platform !== "win32" && hasChildExited(child) &&
      ownedGroup !== undefined && ownedGroup === child.pid && ownedGroup > 1) {
    try {
      process.kill(-ownedGroup, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return { remainingPids: [] };
    }
    return { remainingPids: [], unverifiedProcessGroupId: ownedGroup };
  }
  return { remainingPids: [...live] };
}

export async function waitForProcessTreeTermination(
  child: ChildProcess,
  options: ProcessTreeTerminatorWaitOptions,
  initialOwnership: ProcessTreeOwnershipResolution,
  terminateProcessTree: TerminateProcessTree,
): Promise<ProcessTreeTerminationResult> {
  if (child.pid == null) {
    return { remainingPids: [] };
  }

  const forceAfterMs = Math.max(options.forceAfterMs ?? DEFAULT_FORCE_AFTER_MS, 0);
  const waitAfterForceMs = Math.max(options.waitAfterForceMs ?? DEFAULT_WAIT_AFTER_FORCE_MS, 0);
  const knownIdentities = initialOwnership.knownIdentities;

  // Removing a Root's child does not mean the detached MCP has been removed; the boundary only relies on the presence of the resume.
  // A forced-kill rebind replaces the tracking set with a re-controlled identity, prohibiting waiting on or re-identifying the naked PID.
  return await new Promise<ProcessTreeTerminationResult>((resolve) => {
    let settled = false;
    let trackedIdentities = initialOwnership.currentIdentities;
    let unverifiedRootPid =
      initialOwnership.childStillOwned &&
      !trackedIdentities.some((identity) => identity.pid === child.pid)
        ? child.pid
        : undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let forceWaitTimer: ReturnType<typeof setTimeout> | undefined;
    let treePollTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      child.off?.("exit", onExit);
      if (forceTimer) clearTimeout(forceTimer);
      if (forceWaitTimer) clearTimeout(forceWaitTimer);
      if (treePollTimer) clearInterval(treePollTimer);
      forceTimer = undefined;
      forceWaitTimer = undefined;
      treePollTimer = undefined;
    };
    const settle = (remainingPids: number[] = [], unverifiedProcessGroupId?: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!remainingPids.length && unverifiedProcessGroupId === undefined && hasChildExited(child)) {
        // A detached member can appear after capture. Observe the group without granting ownership.
        resolve(reportUnverifiedProcesses(child, [], options.ownedProcessGroupId));
        return;
      }
      resolve(unverifiedProcessGroupId ? { remainingPids, unverifiedProcessGroupId } : { remainingPids });
    };
    const settleIfTreeExited = () => {
      const hasRunningVerifiedProcess = trackedIdentities.some((identity) =>
        isPidAlive(identity.pid),
      );
      const hasRunningUnverifiedRoot =
        unverifiedRootPid !== undefined && !hasChildExited(child) && isPidAlive(unverifiedRootPid);
      if (!hasRunningVerifiedProcess && !hasRunningUnverifiedRoot) {
        settle();
      }
    };
    const startTreePolling = () => {
      if (!treePollTimer && !settled) {
        treePollTimer = setInterval(settleIfTreeExited, 25);
      }
    };
    const collectRemainingPids = (): number[] => {
      const remainingPids = trackedIdentities
        .filter((identity) => isPidAlive(identity.pid))
        .map((identity) => identity.pid);
      if (
        unverifiedRootPid !== undefined &&
        !hasChildExited(child) &&
        isPidAlive(unverifiedRootPid)
      ) {
        remainingPids.push(unverifiedRootPid);
      }
      return remainingPids;
    };
    const onExit = () => {
      unverifiedRootPid = undefined;
      // Only observe whether a verified PID is still alive; a real force pass re-verifies identities.
      settleIfTreeExited();
      if (!settled) startTreePolling();
    };
    const scheduleForceWait = () => {
      if (forceWaitTimer || settled) return;
      if (waitAfterForceMs === 0) {
        settle(collectRemainingPids());
        return;
      }
      forceWaitTimer = setTimeout(() => {
        const remainingPids = collectRemainingPids();
        if (remainingPids.length > 0) {
          warn(
            options,
            `runtime The process tree remains after compulsory recycling pid=${remainingPids.join(",")}`,
          );
        }
        settle(remainingPids);
      }, waitAfterForceMs);
    };
    const onForceCleanup = (result: ForceCleanupResult) => {
      if (settled) return;
      if (result.verificationFailed) {
        // An unreadable table gives no evidence that any tracked process has exited.
        const report = reportUnverifiedProcesses(child, trackedIdentities, options.ownedProcessGroupId);
        settle(report.remainingPids, report.unverifiedProcessGroupId);
        return;
      }
      debug(options, "runtime process tree force cleanup completed", {
        trackedPids: result.identities.map((identity) => identity.pid),
        unverifiedRootPid: result.unverifiedRootPid,
      });
      // Here you have to replace instead of combining: the old fast card identity may have failed, continuing to retain will take the new process
      // It is wrong to be left, and let the follow up wait/The logs lose the process’s ownership.
      trackedIdentities = result.identities;
      unverifiedRootPid = result.unverifiedRootPid;
      settleIfTreeExited();
      if (!settled) {
        startTreePolling();
        scheduleForceWait();
      }
    };

    child.once("exit", onExit);
    const waitOptions: WaitInternalOptions = {
      ...options,
      forceAfterMs,
      // The force pass reads the process table without blocking and signals nothing once settled.
      forceCleanupAsync: true,
      isForceCleanupCancelled: () => settled,
      keepForceTimerRef: true,
      knownIdentities,
      resolvedOwnership: initialOwnership,
      onForceCleanup,
      onForceTimerScheduled: (timer) => {
        forceTimer = timer;
      },
    };
    terminateProcessTree(child, waitOptions);

    settleIfTreeExited();
    if (!settled && hasChildExited(child)) {
      startTreePolling();
    }
  });
}
