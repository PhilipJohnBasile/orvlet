import { execFile, type ChildProcess, type ExecException } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import {
  HOST_PROCESS_TABLE_SOURCE,
  PROCESS_LOOKUP_MAX_BUFFER,
  PROCESS_LOOKUP_TIMEOUT_MS,
  PROCESS_TABLE_READ_ERROR_MESSAGE,
  captureExitedRootDescendantsSnapshot,
  collectProcessTreeCandidates,
  isValidProcessGroupId,
  matchCurrentIdentities,
  mergeLinuxProcStat,
  parseLinuxProcStat,
  parsePosixProcessList,
  processGroupSnapshotFromIdentities,
  processTableArguments,
  processTableSignalMessage,
  processTableStatusMessage,
  processTreeSnapshotFromIdentities,
  selectTrackedTableEntries,
} from "#src/process/processTreeSnapshot.js";
import type {
  ProcessIdentity,
  ProcessTableSource,
  ProcessTreeSnapshot,
  ProcessTreeTerminatorOptions,
} from "#src/process/processTreeTypes.js";

// Non-blocking process-table reads (specs/process-lifecycle.md). Same `ps` arguments, timeout,
// output limit, parser, /proc fallback and failure handling as the synchronous reader in
// processTreeSnapshot.ts, so both give the same result for the same table. Never blocks the event
// loop, never spawns a process per pid, and returns an empty table on any failure.

/** At most this many `/proc` reads are in flight at once. */
const PROC_READ_CONCURRENCY = 32;

/** Loads one process table on first use and returns that same table afterwards. */
export type ProcessTableLoader = () => Promise<readonly ProcessIdentity[]>;

function warn(options: ProcessTreeTerminatorOptions, message: string, ...args: unknown[]): void {
  options.log?.warn(options.traceId, message, ...args);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface PsOutcome {
  stdout: string;
  error?: ExecException;
}

function runPs(source: ProcessTableSource, args: string[]): Promise<PsOutcome> {
  return new Promise((resolve) => {
    try {
      execFile(
        source.psCommand,
        args,
        {
          encoding: "utf8",
          maxBuffer: PROCESS_LOOKUP_MAX_BUFFER,
          timeout: PROCESS_LOOKUP_TIMEOUT_MS,
          windowsHide: true,
        },
        (error, stdout) => {
          resolve(error ? { stdout: String(stdout ?? ""), error } : { stdout: String(stdout) });
        },
      );
    } catch (error) {
      resolve({ stdout: "", error: error as ExecException });
    }
  });
}

/**
 * `spawnSync` reports a spawn failure, a timeout and an output overflow through `result.error`;
 * `execFile` reports them as an error with a string code or `killed`. Exit statuses and external
 * signals are the other cases, matching the synchronous reader's later branches.
 */
function isReadError(error: NonNullable<PsOutcome["error"]>): boolean {
  return error.killed === true || typeof error.code === "string";
}

/**
 * Reads the Linux process table from `/proc` without blocking. Undefined when `/proc` cannot be
 * listed; a process that exits between listing and reading is left out.
 */
export async function readLinuxProcProcessListAsync(
  procRoot: string,
): Promise<ProcessIdentity[] | undefined> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return undefined;
  }
  const pids = entries.filter((entry) => /^\d+$/.test(entry));
  const identities = await mapWithConcurrency(pids, PROC_READ_CONCURRENCY, async (entry) => {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0) {
      return undefined;
    }
    try {
      return parseLinuxProcStat(pid, await readFile(`${procRoot}/${entry}/stat`, "utf8"));
    } catch {
      // The process exited between listing and reading; it is no longer part of the table.
      return undefined;
    }
  });
  return identities.filter((identity): identity is ProcessIdentity => identity !== undefined);
}

/** Asynchronous counterpart of `readProcessTable`, with the same results and warnings. */
export async function readProcessTableAsync(
  options: ProcessTreeTerminatorOptions,
  source: ProcessTableSource = options.processTableSource ?? HOST_PROCESS_TABLE_SOURCE,
): Promise<ProcessIdentity[]> {
  try {
    const { args, includeCommand } = processTableArguments(source.platform);
    const { stdout, error } = await runPs(source, args);
    if (error && isReadError(error)) {
      if (source.platform === "linux") {
        const fromProc = await readLinuxProcProcessListAsync(source.procRoot);
        if (fromProc) {
          return fromProc;
        }
      }
      warn(options, PROCESS_TABLE_READ_ERROR_MESSAGE, error);
      return [];
    }
    if (error?.signal === "SIGTERM" || error?.signal === "SIGKILL") {
      warn(options, processTableSignalMessage(error.signal));
      return [];
    }
    if (error || !stdout) {
      const status = error ? (typeof error.code === "number" ? error.code : null) : 0;
      warn(options, processTableStatusMessage(status));
      return [];
    }
    return parsePosixProcessList(stdout, includeCommand);
  } catch (error) {
    // Safe on failure: an empty table means nothing is treated as owned, so nothing is signalled.
    warn(options, PROCESS_TABLE_READ_ERROR_MESSAGE, error);
    return [];
  }
}

/** A loader that reads the table at most once, for every check within one termination. */
export function createProcessTableLoader(options: ProcessTreeTerminatorOptions): ProcessTableLoader {
  let table: Promise<readonly ProcessIdentity[]> | undefined;
  return () => {
    table ??= readProcessTableAsync(options);
    return table;
  };
}

async function refineLinuxProcessIdentityAsync(
  identity: ProcessIdentity,
): Promise<ProcessIdentity | undefined> {
  try {
    return mergeLinuxProcStat(identity, await readFile(`/proc/${identity.pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

/** Asynchronous counterpart of the Linux `/proc` start-tick refinement; a no-op elsewhere. */
export async function refineProcessIdentitiesAsync(
  identities: readonly ProcessIdentity[],
): Promise<ProcessIdentity[]> {
  if (process.platform !== "linux") {
    return [...identities];
  }
  const refined = await mapWithConcurrency(
    identities,
    PROC_READ_CONCURRENCY,
    refineLinuxProcessIdentityAsync,
  );
  return refined.filter((identity): identity is ProcessIdentity => identity !== undefined);
}

export async function filterCurrentProcessIdentitiesAsync(
  identities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
  loadTable: ProcessTableLoader = createProcessTableLoader(options),
): Promise<ProcessIdentity[]> {
  if (identities.length === 0) {
    return [];
  }
  return matchCurrentIdentities(
    identities,
    await refineProcessIdentitiesAsync(selectTrackedTableEntries(identities, await loadTable())),
  );
}

export async function captureProcessTreeSnapshotAsync(
  child: ChildProcess,
  options: ProcessTreeTerminatorOptions = {},
  loadTable: ProcessTableLoader = createProcessTableLoader(options),
): Promise<ProcessTreeSnapshot | undefined> {
  const rootPid = child.pid;
  if (rootPid == null) {
    return undefined;
  }
  const candidates = collectProcessTreeCandidates(rootPid, await loadTable());
  if (!candidates) {
    return undefined;
  }
  return processTreeSnapshotFromIdentities(rootPid, await refineProcessIdentitiesAsync(candidates));
}

export async function captureProcessGroupSnapshotAsync(
  processGroupId: number,
  options: ProcessTreeTerminatorOptions = {},
  loadTable: ProcessTableLoader = createProcessTableLoader(options),
): Promise<ProcessTreeSnapshot | undefined> {
  if (!isValidProcessGroupId(processGroupId)) {
    return undefined;
  }
  const members = (await loadTable()).filter(
    (identity) => identity.processGroupId === processGroupId,
  );
  return processGroupSnapshotFromIdentities(
    processGroupId,
    await refineProcessIdentitiesAsync(members),
  );
}

export async function captureExitedRootDescendantsSnapshotAsync(
  rootPid: number,
  options: ProcessTreeTerminatorOptions = {},
): Promise<ProcessTreeSnapshot | undefined> {
  return captureExitedRootDescendantsSnapshot(rootPid, options);
}
