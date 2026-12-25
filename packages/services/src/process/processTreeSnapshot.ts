import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import type {
  ProcessIdentity,
  ProcessTableSource,
  ProcessTreeSnapshot,
  ProcessTreeTerminatorOptions,
} from "#src/process/processTreeTypes.js";

/** Shared by the synchronous and asynchronous table readers so both behave the same. */
export const PROCESS_LOOKUP_TIMEOUT_MS = 1_000;
/**
 * Room for a busy Mac's whole table with full command lines, set on both readers. Node's default of
 * 1 MiB can overflow there, and a table that cannot be read leaves a stopped tree's children running.
 */
export const PROCESS_LOOKUP_MAX_BUFFER = 64 * 1024 * 1024;

function warn(options: ProcessTreeTerminatorOptions, message: string, ...args: unknown[]): void {
  options.log?.warn(options.traceId, message, ...args);
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonNegativeInteger(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parsePosixProcessList(stdout: string, includeCommand: boolean): ProcessIdentity[] {
  const identities: ProcessIdentity[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    const [pidText, parentPidText, processGroupIdText] = fields;
    const pid = parsePositiveInteger(pidText);
    const parentPid = parseNonNegativeInteger(parentPidText);
    const processGroupId = parsePositiveInteger(processGroupIdText);
    const lstart = fields.slice(3, 8).join(" ");
    const command = includeCommand ? fields.slice(8).join(" ") : "";
    // Darwin's ps exposes lstart in seconds; added the full command as a reuse test.
    // Linux then uses /proc start ticks to overwrite the value.
    const startTime = includeCommand ? `${lstart}|command:${command}` : lstart;
    if (pid === undefined || parentPid === undefined || !processGroupId || !startTime) {
      continue;
    }
    identities.push({ parentPid, pid, processGroupId, startTime });
  }
  return identities;
}

export type { ProcessTableSource } from "#src/process/processTreeTypes.js";

export const HOST_PROCESS_TABLE_SOURCE: ProcessTableSource = {
  get platform() {
    return process.platform;
  },
  psCommand: "ps",
  procRoot: "/proc",
};

/**
 * Parses one Linux `/proc/<pid>/stat` line. The command name (field 2) may contain spaces and
 * parentheses, so fields are counted from the last ")". Field 22 is the start time in clock ticks
 * since boot, which tells a reused pid apart from the original process.
 */
export function parseLinuxProcStat(pid: number, stat: string): ProcessIdentity | undefined {
  const commandEnd = stat.lastIndexOf(")");
  if (commandEnd < 0) {
    return undefined;
  }
  const fieldsAfterCommand = stat
    .slice(commandEnd + 2)
    .trim()
    .split(/\s+/);
  const parentPid = parseNonNegativeInteger(fieldsAfterCommand[1]);
  const processGroupId = parsePositiveInteger(fieldsAfterCommand[2]);
  const startTimeTicks = fieldsAfterCommand[19];
  if (parentPid === undefined || !processGroupId || !startTimeTicks || !/^\d+$/.test(startTimeTicks)) {
    return undefined;
  }
  return { parentPid, pid, processGroupId, startTime: `linux-ticks:${startTimeTicks}` };
}

/**
 * Reads the process table from `/proc` on a Linux host. Used when `ps` cannot run, which is the
 * case on minimal container images without procps (for example debian:bookworm-slim). Returns
 * undefined when `/proc` itself cannot be listed.
 */
export function readLinuxProcProcessList(procRoot: string): ProcessIdentity[] | undefined {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return undefined;
  }
  const identities: ProcessIdentity[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = parsePositiveInteger(entry);
    if (pid === undefined) {
      continue;
    }
    try {
      const identity = parseLinuxProcStat(pid, readFileSync(`${procRoot}/${entry}/stat`, "utf8"));
      if (identity) {
        identities.push(identity);
      }
    } catch {
      // The process exited between listing and reading; it is no longer part of the table.
    }
  }
  return identities;
}

/** The `ps` arguments for a platform; macOS adds the command as a pid-reuse check. */
export function processTableArguments(platform: NodeJS.Platform): {
  args: string[];
  includeCommand: boolean;
} {
  const includeCommand = platform === "darwin";
  return {
    args: includeCommand
      ? ["-axo", "pid=,ppid=,pgid=,lstart=,command="]
      : ["-eo", "pid=,ppid=,pgid=,lstart="],
    includeCommand,
  };
}

/**
 * Synchronous reader, kept only for the fire-and-forget `terminateProcessTree` that cannot await
 * (dispose and exit paths). Everything that can await uses `readProcessTableAsync`.
 */
export function readProcessTable(
  options: ProcessTreeTerminatorOptions,
  source: ProcessTableSource = options.processTableSource ?? HOST_PROCESS_TABLE_SOURCE,
): ProcessIdentity[] {
  const { args, includeCommand } = processTableArguments(source.platform);
  const result = spawnSync(source.psCommand, args, {
    encoding: "utf8",
    maxBuffer: PROCESS_LOOKUP_MAX_BUFFER,
    timeout: PROCESS_LOOKUP_TIMEOUT_MS,
  });
  if (result.error && source.platform === "linux") {
    const fromProc = readLinuxProcProcessList(source.procRoot);
    if (fromProc) {
      return fromProc;
    }
  }
  if (result.error) {
    warn(options, PROCESS_TABLE_READ_ERROR_MESSAGE, result.error);
    return [];
  }
  if (result.signal === "SIGTERM" || result.signal === "SIGKILL") {
    warn(options, processTableSignalMessage(result.signal));
    return [];
  }
  if (result.status !== 0 || !result.stdout) {
    warn(options, processTableStatusMessage(result.status));
    return [];
  }
  return parsePosixProcessList(result.stdout, includeCommand);
}

export const PROCESS_TABLE_READ_ERROR_MESSAGE =
  "Could not read the process table for process cleanup:";

export function processTableSignalMessage(signal: string): string {
  return `Reading the process table for process cleanup timed out (signal=${signal}).`;
}

export function processTableStatusMessage(status: number | null | undefined): string {
  return `Reading the process table for process cleanup failed (status=${status ?? "unknown"}).`;
}

function readPosixProcessList(options: ProcessTreeTerminatorOptions): ProcessIdentity[] {
  return readProcessTable(options);
}

function refineLinuxProcessIdentity(identity: ProcessIdentity): ProcessIdentity | undefined {
  if (process.platform !== "linux") {
    return identity;
  }
  try {
    // The /proc start tick is more precise than ps lstart (seconds), so a pid reused within the
    // same second is not mistaken for the original process.
    return mergeLinuxProcStat(identity, readFileSync(`/proc/${identity.pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

/** Applies one `/proc/<pid>/stat` read to a table identity; shared by the sync and async readers. */
export function mergeLinuxProcStat(
  identity: ProcessIdentity,
  stat: string,
): ProcessIdentity | undefined {
  const current = parseLinuxProcStat(identity.pid, stat);
  if (
    !current ||
    current.parentPid !== identity.parentPid ||
    current.processGroupId !== identity.processGroupId
  ) {
    // The pid was reused or reparented between the table read and /proc; never mix identities.
    return undefined;
  }
  return { ...identity, ...current };
}

function refineProcessIdentities(identities: readonly ProcessIdentity[]): ProcessIdentity[] {
  if (process.platform !== "linux") {
    return [...identities];
  }
  return identities
    .map((identity) => refineLinuxProcessIdentity(identity))
    .filter((identity): identity is ProcessIdentity => identity !== undefined);
}

function collectDescendantIdentitiesFromProcessList(
  rootPid: number,
  identities: readonly ProcessIdentity[],
): ProcessIdentity[] {
  const childrenByParentPid = new Map<number, ProcessIdentity[]>();
  for (const identity of identities) {
    const children = childrenByParentPid.get(identity.parentPid) ?? [];
    children.push(identity);
    childrenByParentPid.set(identity.parentPid, children);
  }

  const descendants: ProcessIdentity[] = [];
  const seen = new Set<number>([rootPid]);
  const visit = (pid: number) => {
    for (const child of childrenByParentPid.get(pid) ?? []) {
      if (seen.has(child.pid)) {
        continue;
      }
      seen.add(child.pid);
      descendants.push(child);
      visit(child.pid);
    }
  };
  visit(rootPid);
  return descendants;
}

/**
 * Table entries for the identities being checked, before /proc refinement. Shared by the sync and
 * async filters so both keep exactly the same identities.
 */
export function selectTrackedTableEntries(
  identities: readonly ProcessIdentity[],
  processList: readonly ProcessIdentity[],
): ProcessIdentity[] {
  const trackedPids = new Set(identities.map((identity) => identity.pid));
  return processList.filter((identity) => trackedPids.has(identity.pid));
}

/** Keeps only identities whose start time (and process group, when known) are still current. */
export function matchCurrentIdentities(
  identities: readonly ProcessIdentity[],
  refinedCurrent: readonly ProcessIdentity[],
): ProcessIdentity[] {
  const currentByPid = new Map(refinedCurrent.map((identity) => [identity.pid, identity]));
  return identities.filter((identity) => {
    const current = currentByPid.get(identity.pid);
    return (
      current?.startTime === identity.startTime &&
      (identity.processGroupId === undefined || current.processGroupId === identity.processGroupId)
    );
  });
}

/**
 * Candidate identities of a child's tree in one table: the root, its descendants by parent pid and,
 * when the root leads its own group, the members of that group. Undefined when the root is absent.
 */
export function collectProcessTreeCandidates(
  rootPid: number,
  processList: readonly ProcessIdentity[],
): ProcessIdentity[] | undefined {
  const rootIdentity = processList.find((identity) => identity.pid === rootPid);
  if (!rootIdentity) {
    // Not created the label rootPid It cannot form process ownership; the return of the half-fast photo will be given
    // Delayed recovery PID Repeated after naked root PID No process trees.
    return undefined;
  }
  const descendantIdentities = collectDescendantIdentitiesFromProcessList(rootPid, processList);
  // POSIX detached root Its own process group leader; If it is ps withdrawal during scanning,
  // The next generation will be reparent, alone PPID The chain will be lost owned PGID The process, only in
  // PGID === root PID Join members of the group, avoid the ordinary child Include snapshots for the homemain process.
  const ownedProcessGroupIdentities =
    rootIdentity.processGroupId === rootPid
      ? processList.filter((identity) => identity.processGroupId === rootPid)
      : [];
  const snapshotCandidates = new Map(
    [rootIdentity, ...descendantIdentities, ...ownedProcessGroupIdentities].map((identity) => [
      identity.pid,
      identity,
    ]),
  );
  return [...snapshotCandidates.values()];
}

/** Builds the snapshot from refined identities; undefined when the root did not survive refinement. */
export function processTreeSnapshotFromIdentities(
  rootPid: number,
  identities: ProcessIdentity[],
): ProcessTreeSnapshot | undefined {
  if (!identities.some((identity) => identity.pid === rootPid)) {
    return undefined;
  }
  return {
    rootPid,
    descendantPids: identities
      .filter((identity) => identity.pid !== rootPid)
      .map((identity) => identity.pid),
    identities,
  };
}

/** Builds a process-group snapshot from refined identities; undefined when the group is empty. */
export function processGroupSnapshotFromIdentities(
  processGroupId: number,
  identities: ProcessIdentity[],
): ProcessTreeSnapshot | undefined {
  if (identities.length === 0) {
    return undefined;
  }
  return {
    rootPid: processGroupId,
    descendantPids: identities
      .filter((identity) => identity.pid !== processGroupId)
      .map((identity) => identity.pid),
    identities,
  };
}

export function isValidProcessGroupId(processGroupId: number): boolean {
  return Number.isInteger(processGroupId) && processGroupId > 0;
}

export function filterCurrentProcessIdentities(
  identities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
): ProcessIdentity[] {
  if (identities.length === 0) {
    return [];
  }
  return matchCurrentIdentities(
    identities,
    refineProcessIdentities(selectTrackedTableEntries(identities, readPosixProcessList(options))),
  );
}

export function captureProcessTreeSnapshot(
  child: ChildProcess,
  options: ProcessTreeTerminatorOptions = {},
): ProcessTreeSnapshot | undefined {
  if (child.pid == null) {
    return undefined;
  }
  const candidates = collectProcessTreeCandidates(child.pid, readPosixProcessList(options));
  if (!candidates) {
    return undefined;
  }
  return processTreeSnapshotFromIdentities(child.pid, refineProcessIdentities(candidates));
}

export function captureProcessGroupSnapshot(
  processGroupId: number,
  options: ProcessTreeTerminatorOptions = {},
): ProcessTreeSnapshot | undefined {
  if (!isValidProcessGroupId(processGroupId)) {
    return undefined;
  }
  // POSIX detached Agent of root Maybe before the group MCP/The tool process is out
  // at this time PPID It has been changed, but the inner nucleus will retain the original before the last member leaves PGID. only when cleanup
  // The boundary Host spawn The time possessed PGID Queries to avoid scanning the processsheet into the protocol heat path.
  return processGroupSnapshotFromIdentities(
    processGroupId,
    refineProcessIdentities(
      readPosixProcessList(options).filter((identity) => identity.processGroupId === processGroupId),
    ),
  );
}

/**
 * Descendants of an owned root that has already exited. POSIX hosts track them through the owned
 * process group instead (captureProcessGroupSnapshot), so there is nothing to capture here.
 */
export function captureExitedRootDescendantsSnapshot(
  _rootPid: number,
  _options: ProcessTreeTerminatorOptions = {},
): ProcessTreeSnapshot | undefined {
  return undefined;
}
