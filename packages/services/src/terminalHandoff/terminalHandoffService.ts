// Local Host implementation of ITerminalHandoffService (specs/terminal-handoff.md). One entry per
// task; the only component that starts or stops a handoff's terminal program. The token of a
// grant stays here and in the program's environment; it is never returned or logged.
import { Emitter } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  SESSION_HANDOFF_TOKEN_ENV,
  type TerminalHandoffEntry,
  type TerminalHandoffReleaseResult,
} from "@orvlet/shared/terminal-handoff";
import type { TerminalProgramLaunch } from "#src/terminal/terminal.js";
import type { ITerminalHandoffService, TerminalHandoffTarget } from "./terminalHandoff.js";
import { defaultIsAlive, detachedProgramRuns, findOwnedDetachedHandoffs } from "./terminalHandoffRecovery.js";

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/u;
export const TERMINAL_HANDOFF_LAUNCH_TTL_MS = 60_000;
export const TERMINAL_HANDOFF_EXIT_WAIT_MS = 10_000;
export const TERMINAL_HANDOFF_RELEASE_RETRY_MS = 5_000;
const RELEASE_RETRY_INTERVAL_MS = 250;

interface RuntimeTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

export interface TerminalHandoffPorts {
  grant(target: RuntimeTarget): Promise<{ token: string }>;
  release(target: RuntimeTarget & { token: string }): Promise<TerminalHandoffReleaseResult>;
  /** The terminal program (agent CLI as TUI); null when this build has none. */
  resolveProgram(
    target: { workspacePath: string; workspaceIdentity?: string },
    taskId: string,
  ): { file: string; args: string[]; env: Record<string, string> } | null;
  /** The integrated terminal's base environment. */
  baseEnv(): NodeJS.ProcessEnv;
  /**
   * Why a handoff cannot start right now, or null. The terminal program is the plain `orvlet` CLI,
   * which has no Host to ask for the storage key, so it cannot use an encrypted session store
   * (specs/encrypted-storage.md, "Key"); the Host refuses up front instead of starting a TUI whose
   * writes the store's guards would abort.
   */
  unavailableReason?(): Promise<string | null>;
  /** Closes an integrated terminal (its program gets SIGHUP). */
  stopTerminal(terminalId: string): Promise<void>;
  /**
   * Detached handoffs (specs/terminal-handoff-after-quit.md). `bind` ties the lease to the program's
   * process as soon as it exists; `inspect` and `releaseRecovered` let a later Host restore and take
   * back a handoff without the token. Absent ports disable recovery.
   */
  bind?(target: RuntimeTarget & { token: string; handoffId: string; ownerPid: number }): Promise<{ status: "bound" | "stale" }>;
  inspect?(target: RuntimeTarget & { handoffId: string; ownerPid: number }): Promise<{ status: "owned" | "notOwned" }>;
  releaseRecovered?(target: RuntimeTarget & { handoffId: string; ownerPid: number }): Promise<TerminalHandoffReleaseResult>;
  /** Handoff programs the terminal host is running (non-secret identity and process only). */
  listDetached?(): Promise<DetachedHandoffSession[]>;
  /** Ends one detached handoff program in the terminal host. */
  stopDetached?(hostSessionId: string): Promise<void>;
  isAlive?(pid: number): boolean;
  createId(): string;
  now?(): number;
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface DetachedHandoffSession {
  hostSessionId: string;
  pid: number;
  workspaceKey: string;
  taskId: string;
  handoffId: string;
  createdAt: number;
}

interface HandoffRecord {
  /** Restored from the terminal host after a restart: no token, the lease is checked by owner. */
  recovered?: { hostSessionId: string; ownerPid: number };
  entry: TerminalHandoffEntry;
  key: string;
  token?: string;
  program: { file: string; args: string[]; env: Record<string, string> };
  launchTimer?: unknown;
  launchPending: boolean;
  exited: Promise<void>;
  markExited(): void;
  finishing?: Promise<void>;
}

export class TerminalHandoffRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalHandoffRequestError";
  }
}

function validate(request: TerminalHandoffTarget): Required<
  Pick<TerminalHandoffTarget, "workspacePath" | "taskId">
> & {
  workspaceIdentity?: string;
} {
  if (!request || typeof request !== "object")
    throw new TerminalHandoffRequestError("The request is not valid.");
  if (typeof request.workspacePath !== "string" || !request.workspacePath.startsWith("/")) {
    throw new TerminalHandoffRequestError("A project folder is required.");
  }
  if (typeof request.taskId !== "string" || !TASK_ID.test(request.taskId)) {
    throw new TerminalHandoffRequestError("The task id is not valid.");
  }
  const identity =
    typeof request.workspaceIdentity === "string" ? request.workspaceIdentity.trim() : "";
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
    throw new TerminalHandoffRequestError("Open in terminal needs a local project.");
  }
  return {
    workspacePath: request.workspacePath,
    taskId: request.taskId,
    ...(identity ? { workspaceIdentity: identity } : {}),
  };
}

function keyOf(target: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}): string {
  return `${target.workspaceIdentity?.trim() || target.workspacePath}\u0000${target.taskId}`;
}


const realTimers = {
  setTimeout: (callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type TerminalHandoffServiceImpl = ITerminalHandoffService & {
  /** For the terminal service: the launch of a handoff, taken once. */
  takeLaunch(handoffId: string): TerminalProgramLaunch | null;
  disposeAll(): void;
};

export function createTerminalHandoffService(
  ports: TerminalHandoffPorts,
): TerminalHandoffServiceImpl {
  const records = new Map<string, HandoffRecord>();
  const byHandoffId = new Map<string, HandoffRecord>();
  const onDidChange = new Emitter<TerminalHandoffEntry[]>();
  const timers = ports.timers ?? realTimers;
  const now = ports.now ?? Date.now;
  const snapshot = () => [...records.values()].map((record) => ({ ...record.entry }));
  const fire = () => onDidChange.fire(snapshot());
  const runtimeTarget = (entry: TerminalHandoffEntry): RuntimeTarget => ({
    workspacePath: entry.workspacePath,
    ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    sessionId: entry.taskId,
  });
  const sleep = (ms: number) => new Promise<void>((resolve) => timers.setTimeout(resolve, ms));

  const remove = (record: HandoffRecord) => {
    if (records.get(record.key) !== record) return;
    records.delete(record.key);
    byHandoffId.delete(record.entry.handoffId);
    if (record.launchTimer !== undefined) timers.clearTimeout(record.launchTimer);
    fire();
  };

  /** Releases the lease; retries while the program is still running. Idempotent per record. */
  const finish = (record: HandoffRecord): Promise<void> => {
    if (record.finishing) return record.finishing;
    record.entry.state = "returning";
    delete record.entry.message;
    fire();
    record.finishing = (async () => {
      const token = record.token;
      const recovered = record.recovered;
      if (!token && !(recovered && ports.releaseRecovered)) {
        remove(record);
        return;
      }
      const deadline = now() + TERMINAL_HANDOFF_RELEASE_RETRY_MS;
      let last: string | undefined;
      for (;;) {
        try {
          const result = token
            ? await ports.release({ ...runtimeTarget(record.entry), token })
            : await ports.releaseRecovered!({
                ...runtimeTarget(record.entry),
                handoffId: record.entry.handoffId,
                ownerPid: recovered!.ownerPid,
              });
          if (result.status !== "stillRunning") {
            ports.logger?.info("terminal handoff returned", {
              taskId: record.entry.taskId,
              status: result.status,
            });
            remove(record);
            return;
          }
          last = "The terminal program is still running. Quit it, then take back control again.";
        } catch (error) {
          last = `The task could not be handed back: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (now() >= deadline) break;
        await sleep(RELEASE_RETRY_INTERVAL_MS);
      }
      ports.logger?.warn("terminal handoff could not be released", { taskId: record.entry.taskId });
      record.entry.message = last;
      record.finishing = undefined;
      fire();
    })();
    return record.finishing;
  };

  const isAlive = ports.isAlive ?? defaultIsAlive;

  /**
   * Restores handoffs a previous Host left running in the terminal host. Only a pass in which the
   * listing and every inspect answered is final; a transient failure is tried again on the next call.
   */
  let recovery: Promise<void> | null = null;
  let recovered = false;
  const recover = () => {
    if (recovered) return Promise.resolve();
    return (recovery ??= recoverOnce().finally(() => {
      recovery = null;
    }));
  };
  const recoverOnce = async () => {
    const { owned, complete } = await findOwnedDetachedHandoffs(
      ports,
      // Local handoffs only; the terminal host's workspace key is the task's project path.
      (session) =>
        !session.workspaceKey.startsWith("/") ||
        !TASK_ID.test(session.taskId) ||
        records.has(keyOf({ workspacePath: session.workspaceKey, taskId: session.taskId })),
    );
    for (const session of owned) {
      const key = keyOf({ workspacePath: session.workspaceKey, taskId: session.taskId });
      if (records.has(key)) continue;
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => {
        markExited = resolve;
      });
      records.set(key, {
        key,
        program: { file: "", args: [], env: {} },
        launchPending: false,
        exited,
        markExited,
        recovered: { hostSessionId: session.hostSessionId, ownerPid: session.pid },
        entry: {
          handoffId: session.handoffId,
          taskId: session.taskId,
          workspacePath: session.workspaceKey,
          state: "active",
          startedAt: session.createdAt,
        },
      });
      ports.logger?.info("detached terminal handoff restored", { taskId: session.taskId });
      fire();
    }
    if (complete) recovered = true;
  };
  const recoveredProgramRuns = (hostSessionId: string, ownerPid: number) =>
    detachedProgramRuns(ports, isAlive, hostSessionId, ownerPid);

  /** A restored handoff whose program has exited is handed back (its lease released). */
  const settleRecovered = async () => {
    // A copy: finishing a record removes it from the map.
    for (const record of Array.from(records.values())) {
      if (
        record.recovered &&
        !record.finishing &&
        !(await recoveredProgramRuns(record.recovered.hostSessionId, record.recovered.ownerPid))
      ) {
        record.markExited();
        await finish(record);
      }
    }
  };

  const service: TerminalHandoffServiceImpl = {
    onDidChange: onDidChange.event,

    async begin(rawRequest) {
      const request = validate(rawRequest);
      await recover();
      const key = keyOf(request);
      if (records.has(key))
        throw new TerminalHandoffRequestError("This task is already open in a terminal.");
      const unavailable = (await ports.unavailableReason?.()) ?? null;
      if (unavailable) throw new TerminalHandoffRequestError(unavailable);
      const program = ports.resolveProgram(request, request.taskId);
      if (!program)
        throw new TerminalHandoffRequestError(
          "The Orvlet terminal program is not available in this build.",
        );
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => {
        markExited = resolve;
      });
      const record: HandoffRecord = {
        key,
        program,
        launchPending: false,
        exited,
        markExited,
        entry: {
          handoffId: ports.createId(),
          taskId: request.taskId,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          state: "starting",
          startedAt: now(),
        },
      };
      records.set(key, record);
      fire();
      let token: string;
      try {
        ({ token } = await ports.grant(runtimeTarget(record.entry)));
      } catch (error) {
        remove(record);
        throw new TerminalHandoffRequestError(
          (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, ""),
        );
      }
      record.token = token;
      if (records.get(key) !== record) {
        // Taken back while the grant was in flight: return the lease at once.
        await ports.release({ ...runtimeTarget(record.entry), token }).catch(() => undefined);
        throw new TerminalHandoffRequestError("The handoff was cancelled.");
      }
      record.launchPending = true;
      byHandoffId.set(record.entry.handoffId, record);
      record.launchTimer = timers.setTimeout(() => {
        record.launchTimer = undefined;
        if (!record.launchPending) return;
        record.launchPending = false;
        ports.logger?.warn("terminal handoff launch expired", { taskId: record.entry.taskId });
        void finish(record);
      }, TERMINAL_HANDOFF_LAUNCH_TTL_MS);
      ports.logger?.info("terminal handoff granted", { taskId: record.entry.taskId });
      return { ...record.entry };
    },

    takeLaunch(handoffId) {
      const record = byHandoffId.get(handoffId);
      if (!record || !record.launchPending || !record.token || records.get(record.key) !== record)
        return null;
      record.launchPending = false;
      if (record.launchTimer !== undefined) {
        timers.clearTimeout(record.launchTimer);
        record.launchTimer = undefined;
      }
      const token = record.token;
      return {
        file: record.program.file,
        args: [...record.program.args],
        persistentHandoff: { handoffId: record.entry.handoffId, taskId: record.entry.taskId },
        cwd: record.entry.workspacePath,
        env: { ...ports.baseEnv(), ...record.program.env, [SESSION_HANDOFF_TOKEN_ENV]: token },
        label: "Orvlet",
        onStarted(terminalId, pid) {
          record.entry.terminalId = terminalId;
          record.entry.state = "active";
          fire();
          // A program in the terminal host may outlive this Host: bind the lease to its process now.
          if (pid !== undefined && ports.bind) {
            void ports
              .bind({ ...runtimeTarget(record.entry), token, handoffId: record.entry.handoffId, ownerPid: pid })
              .then(
                (result) => {
                  if (result.status !== "bound") ports.logger?.warn("terminal handoff lease was not bound", { taskId: record.entry.taskId });
                },
                () => ports.logger?.warn("terminal handoff lease could not be bound", { taskId: record.entry.taskId }),
              );
          }
        },
        onExit() {
          delete record.entry.terminalId;
          record.markExited();
          void finish(record);
        },
      };
    },

    async takeBack(rawRequest) {
      const request = validate(rawRequest);
      await recover();
      const record = records.get(keyOf(request));
      if (!record) return null;
      if (record.recovered) {
        const { hostSessionId, ownerPid } = record.recovered;
        await ports.stopDetached?.(hostSessionId).catch(() => undefined);
        const deadline = now() + TERMINAL_HANDOFF_EXIT_WAIT_MS;
        let running = await recoveredProgramRuns(hostSessionId, ownerPid);
        while (running && now() < deadline) {
          await sleep(RELEASE_RETRY_INTERVAL_MS);
          running = await recoveredProgramRuns(hostSessionId, ownerPid);
        }
        if (!running) record.markExited();
      } else if (record.entry.terminalId) {
        const terminalId = record.entry.terminalId;
        await ports.stopTerminal(terminalId).catch(() => undefined);
        await Promise.race([record.exited, sleep(TERMINAL_HANDOFF_EXIT_WAIT_MS)]);
      } else if (record.launchPending) {
        record.launchPending = false;
      }
      await finish(record);
      return records.get(record.key) === record ? { ...record.entry } : null;
    },

    async list() {
      await recover();
      await settleRecovered();
      return snapshot();
    },

    disposeAll() {
      for (const record of records.values()) {
        if (record.launchTimer !== undefined) timers.clearTimeout(record.launchTimer);
      }
      records.clear();
      byHandoffId.clear();
      onDidChange.dispose();
    },
  };
  return service;
}
