// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// macOS kernel process identity via Mach TASK_AUDIT_TOKEN and proc_signal_with_audittoken
// (specs/process-lifecycle.md, row 3295). Main owns only native process recovery, never task state.
import { execFile } from "node:child_process";
import { constants as FS_CONSTANTS } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import * as NodeOS from "node:os";
import { join } from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(execFile);
const HELPER_TIMEOUT_MS = 2_000;

// mach/task_info.h: TASK_AUDIT_TOKEN returns eight native uint32_t words (32 bytes).
const TASK_AUDIT_TOKEN = 15;
const AUDIT_TOKEN_WORDS = 8;
const AUDIT_TOKEN_BYTES = AUDIT_TOKEN_WORDS * Uint32Array.BYTES_PER_ELEMENT;
const AUDIT_TOKEN_PID_OFFSET = 5 * Uint32Array.BYTES_PER_ELEMENT;
const PROC_PIDPATH_MAXSIZE = 4096;
// sys/proc_info.h: proc_bsdshortinfo begins with pbsi_pid (uint32) and pbsi_ppid (uint32).
const PROC_PIDT_SHORTBSDINFO = 13;
const PROC_PIDT_SHORTBSDINFO_SIZE = 64;

export const isProcessAuditToken = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

export const auditTokenPid = (token: string): number => {
  if (!isProcessAuditToken(token)) {
    throw new Error("Invalid 32-byte process identity token.");
  }
  return Buffer.from(token, "hex").readUInt32LE(AUDIT_TOKEN_PID_OFFSET);
};

export type MaybePromise<T> = T | Promise<T>;

export interface ProcessIdentityProvider {
  readonly read: (pid: number) => MaybePromise<string | undefined>;
  readonly executable: (pid: number) => MaybePromise<string | undefined>;
  readonly parent: (pid: number) => MaybePromise<number | undefined>;
  readonly signal: (token: string, signal: "SIGTERM" | "SIGKILL") => MaybePromise<void>;
}

export type MacProcessAuditToken = ProcessIdentityProvider;

/**
 * Off-main-thread macOS process identity provider backed by the zero-dependency pure-C helper
 * (`packages/desktop/native/process-audit-token/main.c`) executed asynchronously via `execFile`.
 */
export function createMacProcessAuditTokenHelperProvider(
  binaryPath: string,
): MacProcessAuditToken {
  const run = async (args: readonly string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync(binaryPath, [...args], {
        encoding: "utf8",
        timeout: HELPER_TIMEOUT_MS,
        maxBuffer: 16 * 1024,
      });
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    async read(pid: number): Promise<string | undefined> {
      if (!isValidPid(pid)) return undefined;
      const token = await run(["read", String(pid)]);
      return token && isProcessAuditToken(token) && auditTokenPid(token) === pid
        ? token
        : undefined;
    },
    async executable(pid: number): Promise<string | undefined> {
      if (!isValidPid(pid)) return undefined;
      return run(["exec", String(pid)]);
    },
    async parent(pid: number): Promise<number | undefined> {
      if (!isValidPid(pid)) return undefined;
      const out = await run(["ppid", String(pid)]);
      if (!out || !/^\d+$/u.test(out)) return undefined;
      const parsed = Number.parseInt(out, 10);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
    },
    async signal(token: string, name: "SIGTERM" | "SIGKILL"): Promise<void> {
      if (!isProcessAuditToken(token)) {
        throw new Error("Invalid macOS audit token");
      }
      await execFileAsync(binaryPath, ["signal", token, name], {
        encoding: "utf8",
        timeout: HELPER_TIMEOUT_MS,
        maxBuffer: 4 * 1024,
      });
    },
  };
}

interface KoffiLib {
  func(signature: string): (...args: unknown[]) => number;
}

interface KoffiModule {
  load(libraryPath: string): KoffiLib;
}

const requireFromHere = createRequire(import.meta.url);
const koffiSpecifier = ["kof", "fi"].join("");

let cachedMacAuditToken: Promise<MacProcessAuditToken> | undefined;

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

/** Path of the packaged helper below Electron's resources directory (specs/process-lifecycle.md). */
export const PACKAGED_PROCESS_AUDIT_TOKEN_HELPER = join("process-audit-token", "orvlet-process-audit-token");

/**
 * Returns the packaged helper below `resourcesPath` when it exists and is executable. `koffi` is not
 * packaged into `app.asar`, so a packaged build depends on this helper for kernel process identity.
 */
export async function resolvePackagedMacProcessAuditTokenHelper(
  resourcesPath: string | undefined,
): Promise<string | undefined> {
  if (!resourcesPath) return undefined;
  const candidate = join(resourcesPath, PACKAGED_PROCESS_AUDIT_TOKEN_HELPER);
  try {
    if (!(await lstat(candidate)).isFile()) return undefined;
    await access(candidate, FS_CONSTANTS.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

/**
 * Signals and inspects macOS processes by their 32-byte kernel audit token so a PID reused after
 * verification can never receive `SIGTERM` or `SIGKILL`. Resolution order: the
 * `ORVLET_PROCESS_AUDIT_TOKEN_BIN` helper, the packaged helper, then `koffi`.
 */
export function loadMacProcessAuditToken(): Promise<MacProcessAuditToken> {
  const configuredHelper = process.env.ORVLET_PROCESS_AUDIT_TOKEN_BIN?.trim();
  if (configuredHelper) {
    return Promise.resolve(createMacProcessAuditTokenHelperProvider(configuredHelper));
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  cachedMacAuditToken ??= resolvePackagedMacProcessAuditTokenHelper(resourcesPath).then((packagedHelper) =>
    packagedHelper ? createMacProcessAuditTokenHelperProvider(packagedHelper) : loadKoffiMacProcessAuditToken(),
  );
  return cachedMacAuditToken;
}

function loadKoffiMacProcessAuditToken(): MacProcessAuditToken {
  const koffi = requireFromHere(koffiSpecifier) as KoffiModule;
  const lib = koffi.load("/usr/lib/libSystem.B.dylib");
  const machTaskSelf = lib.func("uint32 mach_task_self()");
  const taskNameForPid = lib.func(
    "int task_name_for_pid(uint32 target_tport, int pid, _Out_ uint32 *tn)",
  );
  const taskInfo = lib.func(
    "int task_info(uint32 target_task, int flavor, _Out_ uint8 *task_info_out, _Inout_ uint32 *task_info_outCnt)",
  );
  const machPortDeallocate = lib.func("int mach_port_deallocate(uint32 task, uint32 name)");
  const procPidpath = lib.func(
    "int proc_pidpath(int pid, _Out_ uint8 *buffer, uint32 buffersize)",
  );
  const procPidinfo = lib.func(
    "int proc_pidinfo(int pid, int flavor, uint64 arg, _Out_ uint8 *buffer, int buffersize)",
  );
  const procSignalWithAudittoken = lib.func(
    "int proc_signal_with_audittoken(const uint8 *token, int sig)",
  );

  const selfPort = machTaskSelf();

  return {
    read(pid: number): string | undefined {
      if (!isValidPid(pid)) return undefined;
      const portOut = new Uint32Array(1);
      const nameResult = taskNameForPid(selfPort, pid, portOut);
      if (nameResult !== 0) return undefined;
      const port = portOut[0] ?? 0;
      if (port === 0) return undefined;
      try {
        const token = Buffer.alloc(AUDIT_TOKEN_BYTES);
        const count = new Uint32Array([AUDIT_TOKEN_WORDS]);
        const infoResult = taskInfo(port, TASK_AUDIT_TOKEN, token, count);
        return infoResult === 0 &&
          count[0] === AUDIT_TOKEN_WORDS &&
          token.readUInt32LE(AUDIT_TOKEN_PID_OFFSET) === pid
          ? token.toString("hex")
          : undefined;
      } finally {
        machPortDeallocate(selfPort, port);
      }
    },
    executable(pid: number): string | undefined {
      if (!isValidPid(pid)) return undefined;
      const buffer = Buffer.alloc(PROC_PIDPATH_MAXSIZE);
      const length = procPidpath(pid, buffer, buffer.byteLength);
      return length > 0 && length <= buffer.byteLength
        ? buffer.toString("utf8", 0, length).replace(/\0+$/u, "")
        : undefined;
    },
    parent(pid: number): number | undefined {
      if (!isValidPid(pid)) return undefined;
      const info = Buffer.alloc(PROC_PIDT_SHORTBSDINFO_SIZE);
      const length = procPidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, info, info.byteLength);
      return length === info.byteLength && info.readUInt32LE(0) === pid
        ? info.readUInt32LE(4)
        : undefined;
    },
    signal(token: string, name: "SIGTERM" | "SIGKILL"): void {
      if (!isProcessAuditToken(token)) {
        throw new Error("Invalid macOS audit token");
      }
      const sig = NodeOS.constants.signals[name];
      const result = procSignalWithAudittoken(Buffer.from(token, "hex"), sig);
      // ESRCH covers a process that exited or whose PID was reused after the last check.
      if (result !== 0 && result !== NodeOS.constants.errno.ESRCH) {
        throw new Error(`macOS could not deliver ${name} (errno ${result})`);
      }
    },
  };
}
