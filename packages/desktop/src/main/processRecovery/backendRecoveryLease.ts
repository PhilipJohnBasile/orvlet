// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Owner-only (0o600, O_NOFOLLOW) process recovery leases keyed by OS boot UUID + kernel process
// identity (specs/process-lifecycle.md, row 3295). Main owns only native daemon/engine process
// lifecycles — never workspace task or session state.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import {
  auditTokenPid,
  isProcessAuditToken,
  loadMacProcessAuditToken,
  type ProcessIdentityProvider,
} from "./macProcessAuditToken.js";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const DIRECTORY_NAME = "orvlet-backend-recovery";
const MAX_RECORD_BYTES = 512;
// Darwin sys/fcntl.h open-time flock flags; Linux uses atomic .partial + rename instead.
const DARWIN_O_SHLOCK = 0x10;
const DARWIN_O_EXLOCK = 0x20;
const OBSERVED_FILE_NAME = /^[0-9a-f]{64}\.[0-9a-f-]{36}\.json$/u;
const SCOPE_PATTERN = /^[0-9a-f]{64}$/u;
const BOOT_ID_PATTERN = /^[0-9a-f-]{36}$/iu;
const DEFAULT_TERMINATE_GRACE_MS = 5_000;
const DEFAULT_KILL_GRACE_MS = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

export interface BackendRecoveryRecord {
  readonly version: 1;
  readonly bootId: string;
  readonly scope: string;
  readonly launcher: string;
  readonly backend: string;
}

export type RecordReadResult = BackendRecoveryRecord | "incomplete" | undefined;

export function decodeBackendRecoveryRecord(raw: string): RecordReadResult {
  try {
    const value = JSON.parse(raw) as Partial<BackendRecoveryRecord> | null;
    if (
      value?.version !== 1 ||
      typeof value.bootId !== "string" ||
      !BOOT_ID_PATTERN.test(value.bootId) ||
      typeof value.scope !== "string" ||
      !SCOPE_PATTERN.test(value.scope) ||
      !isProcessAuditToken(value.launcher) ||
      !isProcessAuditToken(value.backend)
    ) {
      return undefined;
    }
    const owner = auditTokenPid(value.launcher);
    const child = auditTokenPid(value.backend);
    if (owner <= 1 || child <= 1 || owner > 0x7fff_ffff || child > 0x7fff_ffff || owner === child) {
      return undefined;
    }
    return {
      version: 1,
      bootId: value.bootId,
      scope: value.scope,
      launcher: value.launcher,
      backend: value.backend,
    };
  } catch {
    return "incomplete";
  }
}

const isErrorCode = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;

function ownsPrivateEntry(info: { uid: number; mode: number }, expectedUid: number | undefined): boolean {
  return (expectedUid === undefined || info.uid === expectedUid) && (info.mode & 0o077) === 0;
}

async function readLeaseRecord(
  filePath: string,
  isDarwin: boolean,
  expectedUid: number | undefined,
): Promise<RecordReadResult> {
  const shlock = isDarwin ? DARWIN_O_SHLOCK : 0;
  const file = await NodeFSP.open(
    filePath,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK | shlock,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      !ownsPrivateEntry(info, expectedUid) ||
      info.size > MAX_RECORD_BYTES
    ) {
      return undefined;
    }
    const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.byteLength, 0);
    return bytesRead > MAX_RECORD_BYTES
      ? undefined
      : decodeBackendRecoveryRecord(bytes.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

type ProcessObservation = "same" | "gone" | "unknown";

async function observeProcess(
  native: ProcessIdentityProvider,
  token: string,
  probePid: (pid: number) => boolean,
): Promise<ProcessObservation> {
  const target = auditTokenPid(token);
  const observed = await native.read(target);
  if (observed !== undefined) return observed === token ? "same" : "gone";
  return probePid(target) ? "unknown" : "gone";
}

function defaultProbePidAlive(pid: number): boolean {
  try {
    NodeProcess.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrorCode(error, "ESRCH");
  }
}

async function waitForProcessExit(
  native: ProcessIdentityProvider,
  token: string,
  graceMs: number,
  pollIntervalMs: number,
  probePid: (pid: number) => boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = performance.now() + graceMs;
  while (performance.now() < deadline) {
    if ((await observeProcess(native, token, probePid)) === "gone") return true;
    await NodeTimersPromises.setTimeout(pollIntervalMs, undefined, { signal });
  }
  return (await observeProcess(native, token, probePid)) === "gone";
}

export async function readCurrentBootId(platform: NodeJS.Platform = NodeProcess.platform): Promise<string> {
  if (platform !== "darwin") {
    throw new Error(`Unsupported process recovery platform: ${platform} (macOS Apple Silicon only)`);
  }
  const bootId = (
    await execFileAsync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 1_000 })
  ).stdout.trim();
  if (!BOOT_ID_PATTERN.test(bootId)) {
    throw new Error("Could not identify the current OS boot session");
  }
  return bootId;
}

export function loadPlatformProcessIdentity(
  platform: NodeJS.Platform = NodeProcess.platform,
): Promise<ProcessIdentityProvider> {
  if (platform === "darwin") return loadMacProcessAuditToken();
  return Promise.reject(new Error(`Unsupported process recovery platform: ${platform} (macOS Apple Silicon only)`));
}

async function canonicalPathWithMissingLeaf(targetPath: string): Promise<string> {
  try {
    return await NodeFSP.realpath(targetPath);
  } catch (error) {
    const parent = NodePath.dirname(targetPath);
    if (!isErrorCode(error, "ENOENT") || parent === targetPath) throw error;
    return NodePath.join(await canonicalPathWithMissingLeaf(parent), NodePath.basename(targetPath));
  }
}

export interface TrackBackendOptions {
  /**
   * Expected executable path for `backendPid`. Defaults to the launcher executable; pass `null`
   * when tracking a child whose binary differs and was already validated by its supervisor, or
   * pass the exact resolved binary path (e.g. `ollama` or `llama-server`).
   */
  readonly expectedExecutable?: string | null;
  readonly verifyParent?: boolean;
}

export interface BackendRecoveryLeaseOptions {
  readonly appDataDirectory: string;
  readonly stateDir: string;
  readonly launcherPid?: number;
  readonly executablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly expectedUid?: number;
  readonly terminateGraceMs?: number;
  readonly killGraceMs?: number;
  readonly pollIntervalMs?: number;
  readonly readBootId?: () => Promise<string>;
  readonly loadIdentity?: () => Promise<ProcessIdentityProvider>;
  readonly probePidAlive?: (pid: number) => boolean;
  readonly onRecovery?: (pid: number) => void;
  readonly onError?: (operation: string, error: unknown) => void;
}

export interface BackendRecoveryLease {
  readonly directory: string;
  track(backendPid: number, options?: TrackBackendOptions): Promise<string | undefined>;
  release(recordPath: string | undefined): Promise<void>;
  recover(signal?: AbortSignal): Promise<number>;
}

export function createBackendRecoveryLease(input: BackendRecoveryLeaseOptions): BackendRecoveryLease {
  const platform = input.platform ?? NodeProcess.platform;
  const isDarwin = platform === "darwin";
  const launcherPid = input.launcherPid ?? NodeProcess.pid;
  const expectedUid = input.expectedUid ?? NodeProcess.getuid?.();
  const terminateGraceMs = input.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
  const killGraceMs = input.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const getBootId = input.readBootId ?? (() => readCurrentBootId(platform));
  const getIdentity = input.loadIdentity ?? (() => loadPlatformProcessIdentity(platform));
  const probePid = input.probePidAlive ?? defaultProbePidAlive;
  const directory = NodePath.join(input.appDataDirectory, DIRECTORY_NAME);

  const computeScope = async () => {
    const appImage = isDarwin ? undefined : NodeProcess.env.APPIMAGE?.trim();
    const baseExec = input.executablePath ?? NodeProcess.execPath;
    const [home, executable, installation] = await Promise.all([
      canonicalPathWithMissingLeaf(input.stateDir),
      canonicalPathWithMissingLeaf(baseExec),
      appImage ? canonicalPathWithMissingLeaf(appImage) : Promise.resolve(undefined),
    ]);
    const prefix = NodeCrypto.createHash("sha256")
      .update(JSON.stringify([home, installation ?? executable]))
      .digest("hex");
    return { prefix, executable };
  };

  const assertPrivateDirectory = async () => {
    const info = await NodeFSP.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !ownsPrivateEntry(info, expectedUid)) {
      throw new Error("Process recovery records must reside in an owner-only 0700 directory");
    }
  };

  const recoverRecord = async (
    native: ProcessIdentityProvider,
    record: BackendRecoveryRecord,
    signal: AbortSignal,
  ): Promise<{ unlink: boolean; signaled: boolean }> => {
    const backendPid = auditTokenPid(record.backend);
    if (backendPid === launcherPid) return { unlink: false, signaled: false };
    if ((await observeProcess(native, record.backend, probePid)) === "gone") {
      return { unlink: true, signaled: false };
    }
    const ownsOrphan = async () => {
      if ((await observeProcess(native, record.launcher, probePid)) !== "gone") return false;
      if ((await observeProcess(native, record.backend, probePid)) !== "same") return false;
      // A failed lookup used to compare unequal to the launcher and authorize a signal.
      const parent = await native.parent(backendPid);
      return parent !== undefined && parent > 0 && parent !== auditTokenPid(record.launcher);
    };

    if (!(await ownsOrphan())) return { unlink: false, signaled: false };

    signal.throwIfAborted();
    input.onRecovery?.(backendPid);
    await native.signal(record.backend, "SIGTERM");
    if (await waitForProcessExit(native, record.backend, terminateGraceMs, pollIntervalMs, probePid, signal)) {
      return { unlink: true, signaled: true };
    }
    if (!(await ownsOrphan())) return { unlink: false, signaled: true };
    signal.throwIfAborted();
    await native.signal(record.backend, "SIGKILL");
    const exited = await waitForProcessExit(native, record.backend, killGraceMs, pollIntervalMs, probePid, signal);
    return { unlink: exited, signaled: true };
  };

  return {
    directory,
    async track(backendPid: number, options?: TrackBackendOptions): Promise<string | undefined> {
      try {
        const [native, bootId, { prefix, executable }] = await Promise.all([
          getIdentity(),
          getBootId(),
          computeScope(),
        ]);
        const expectedExec =
          options?.expectedExecutable === null
            ? null
            : options?.expectedExecutable !== undefined
              ? await canonicalPathWithMissingLeaf(options.expectedExecutable)
              : executable;
        const launcher = await native.read(launcherPid);
        const backend = await native.read(backendPid);
        const verifyParent = options?.verifyParent !== false;
        if (
          launcher === undefined ||
          backend === undefined ||
          (verifyParent && (await native.parent(backendPid)) !== launcherPid) ||
          (expectedExec !== null && (await native.executable(backendPid)) !== expectedExec) ||
          (await native.read(backendPid)) !== backend
        ) {
          throw new Error("Could not verify desktop ownership of the target process");
        }
        await NodeFSP.mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
          if (!isErrorCode(error, "EEXIST")) throw error;
        });
        await assertPrivateDirectory();
        const recordPath = NodePath.join(directory, `${prefix}.${NodeCrypto.randomUUID()}.json`);
        const writePath = isDarwin ? recordPath : `${recordPath}.partial`;
        const exlock = isDarwin ? DARWIN_O_EXLOCK : 0;
        const file = await NodeFSP.open(
          writePath,
          NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_EXCL |
            NodeFS.constants.O_NOFOLLOW |
            exlock,
          0o600,
        );
        try {
          await file.writeFile(
            JSON.stringify({ version: 1, bootId, scope: prefix, launcher, backend }),
            "utf8",
          );
        } finally {
          await file.close();
        }
        if (writePath !== recordPath) await NodeFSP.rename(writePath, recordPath);
        return recordPath;
      } catch (error) {
        input.onError?.("record process lease", error);
        return undefined;
      }
    },

    async release(recordPath: string | undefined): Promise<void> {
      if (!recordPath) return;
      if (NodePath.dirname(recordPath) !== directory || !OBSERVED_FILE_NAME.test(NodePath.basename(recordPath))) {
        return;
      }
      await NodeFSP.unlink(recordPath).catch((error: unknown) => {
        if (!isErrorCode(error, "ENOENT")) input.onError?.("release process lease", error);
      });
    },

    async recover(signal: AbortSignal = new AbortController().signal): Promise<number> {
      let recoveredCount = 0;
      try {
        await assertPrivateDirectory();
        const { prefix } = await computeScope();
        const names = (await NodeFSP.readdir(directory)).filter(
          (name) => name.startsWith(`${prefix}.`) && OBSERVED_FILE_NAME.test(name),
        );
        if (names.length === 0) return 0;

        const [bootId, native] = await Promise.all([getBootId(), getIdentity()]);
        await Promise.all(
          names.map(async (name) => {
            const recordPath = NodePath.join(directory, name);
            try {
              const record = await readLeaseRecord(recordPath, isDarwin, expectedUid);
              if (record === "incomplete") {
                await NodeFSP.unlink(recordPath);
                return;
              }
              if (record === undefined || record.scope !== prefix) return;
              if (record.bootId !== bootId) {
                await NodeFSP.unlink(recordPath);
                return;
              }
              const outcome = await recoverRecord(native, record, signal);
              if (outcome.signaled) recoveredCount += 1;
              if (outcome.unlink) await NodeFSP.unlink(recordPath);
            } catch (error) {
              if (!signal.aborted && !isErrorCode(error, "ENOENT") && !isErrorCode(error, "EAGAIN")) {
                input.onError?.("recover process lease", error);
              }
            }
          }),
        );
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) input.onError?.("read process lease directory", error);
      }
      return recoveredCount;
    },
  };
}
