import type { TraceId } from "@orvlet/shared";

export interface ProcessTreeTerminatorLogger {
  debug?: (traceId: TraceId | undefined, ...args: unknown[]) => void;
  warn: (traceId: TraceId | undefined, ...args: unknown[]) => void;
}

export interface ProcessTreeTerminatorOptions {
  traceId?: TraceId;
  log?: ProcessTreeTerminatorLogger;
  forceAfterMs?: number;
  keepForceTimerRef?: boolean;
  /** On POSIX hosts, spawn(detached=true) creates an independent process group; used only for cleanup boundaries. */
  ownedProcessGroupId?: number;
  /** Where the process table is read from. Tests replace it; production leaves it unset (the host). */
  processTableSource?: ProcessTableSource;
}

/** Where the process table is read from; tests replace it, production uses the host. */
export interface ProcessTableSource {
  platform: NodeJS.Platform;
  psCommand: string;
  procRoot: string;
}

export interface ProcessIdentity {
  parentPid: number;
  pid: number;
  processGroupId?: number;
  startTime: string;
}

export interface ProcessTreeOwnershipResolution {
  childStillOwned: boolean;
  currentIdentities: ProcessIdentity[];
  knownIdentities: ProcessIdentity[];
}

export interface ProcessTreeTerminationResult {
  remainingPids: number[];
  /** Observation only. The leader has exited and member identities could not be verified. */
  unverifiedProcessGroupId?: number;
}

export interface ProcessTreeSnapshot {
  rootPid: number;
  descendantPids: readonly number[];
  identities: readonly ProcessIdentity[];
}

export interface ProcessTreeTerminatorWaitOptions extends ProcessTreeTerminatorOptions {
  snapshot?: ProcessTreeSnapshot;
  waitAfterForceMs?: number;
}
