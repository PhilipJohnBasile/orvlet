// Clients of the agent keeper (specs/external-agents.md, "Keep external agents running after quit"):
// start a keeper, attach to one with its record's token, shut one down, and End all with the orphan
// rules (a PID is signalled only when `ps` shows it is an agent keeper).
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { basename, join } from "node:path";
import { isOrvletFileLockTimeoutError } from "../errors.js";
import { withFileLock } from "../node/privateFilePersistence.js";
import { promisify } from "node:util";
import { psStartTimeEnv } from "../process-start.js";
import { survivingAgentGroupMembers } from "./process-group.js";
import {
  AGENT_KEEPER_LOCK_FILE,
  AGENT_KEEPER_LOCK_WAIT_MS,
  AGENT_KEEPER_PROCESS_TITLE,
  AGENT_KEEPER_PROTOCOL_VERSION,
  listAgentKeeperFolders,
  processIsAlive,
  readAgentKeeperRecord,
  removeAgentKeeperRecordIf,
  removeStaleSocket,
  type AgentKeeperRecord,
} from "./record.js";

export { survivingAgentGroupMembers } from "./process-group.js";

const execFileAsync = promisify(execFile);
const START_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 3_000;
const ORPHAN_TERM_GRACE_MS = 3_000;

export interface AgentKeeperStartInput {
  keeperCommand: { file: string; args: string[] };
  keeperEnv: NodeJS.ProcessEnv;
  folder: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  agentId: string;
  idleMinutes: number;
  fingerprint: string;
  idleMs?: number;
}

export function newAgentKeeperToken(): string {
  return randomBytes(32).toString("hex");
}

const KEEPER_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "ELECTRON_RUN_AS_NODE"] as const;

/** The keeper's own environment: the minimum it needs to run (the agent gets its own, explicit one). */
export function agentKeeperEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const minimal: NodeJS.ProcessEnv = {};
  for (const key of KEEPER_ENV_KEYS) if (env[key] !== undefined) minimal[key] = env[key];
  return minimal;
}

/** Starts a detached keeper and resolves once it listens; the token is returned for the attach. */
export async function startAgentKeeperProcess(input: AgentKeeperStartInput): Promise<{ token: string; socketPath: string }> {
  const token = newAgentKeeperToken();
  const child = spawn(input.keeperCommand.file, input.keeperCommand.args, {
    detached: true,
    env: agentKeeperEnvironment(input.keeperEnv),
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const config = {
    folder: input.folder,
    command: input.command,
    args: [...input.args],
    cwd: input.cwd,
    env: input.env,
    token,
    agentId: input.agentId,
    idleMinutes: input.idleMinutes,
    fingerprint: input.fingerprint,
    ...(input.idleMs ? { idleMs: input.idleMs } : {}),
  };
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(`${JSON.stringify(config)}\n`);
  const reply = await new Promise<{ type?: string; socketPath?: string; message?: string }>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("The agent keeper did not start.")), START_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as { type?: string; socketPath?: string });
      } catch {
        reject(new Error("The agent keeper answered with an invalid line."));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("The agent keeper exited while starting."));
    });
  });
  child.stdout?.destroy();
  child.unref();
  if (reply.type !== "listening" || !reply.socketPath) {
    throw new Error(reply.message ?? "The agent keeper could not start the agent.");
  }
  return { token, socketPath: reply.socketPath };
}

export interface AgentKeeperAttachment {
  socket: Socket;
  agentPid: number;
  /** Lines received after the `attached` answer, before the caller took over the socket. */
  pending: string;
}

/** Sends the first line and waits for the keeper's answer. */
function hello(socketPath: string, line: unknown): Promise<{ socket: Socket; answer: Record<string, unknown>; rest: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("The agent keeper did not answer."));
    }, CONNECT_TIMEOUT_MS);
    socket.setEncoding("utf8");
    const onData = (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      socket.off("data", onData);
      try {
        resolve({ socket, answer: JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>, rest: buffer.slice(newline + 1) });
      } catch {
        socket.destroy();
        reject(new Error("The agent keeper answered with an invalid line."));
      }
    };
    socket.on("data", onData);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("The agent keeper closed the connection."));
    });
    socket.once("connect", () => socket.write(`${JSON.stringify(line)}\n`));
  });
}

export async function attachAgentKeeper(socketPath: string, token: string): Promise<AgentKeeperAttachment> {
  const { socket, answer, rest } = await hello(socketPath, { type: "attach", version: AGENT_KEEPER_PROTOCOL_VERSION, token });
  if (answer.type !== "attached" || typeof answer.agentPid !== "number") {
    socket.destroy();
    throw new Error(answer.type === "busy" ? "Another Orvlet process is attached to this agent." : "The agent keeper refused the attach.");
  }
  socket.removeAllListeners("close");
  socket.removeAllListeners("error");
  return { socket, agentPid: answer.agentPid, pending: rest };
}

export async function shutdownAgentKeeper(record: Pick<AgentKeeperRecord, "socketPath" | "token">): Promise<void> {
  const { socket, answer } = await hello(record.socketPath, { type: "shutdown", version: AGENT_KEEPER_PROTOCOL_VERSION, token: record.token });
  socket.destroy();
  if (answer.type !== "ending") throw new Error("The agent keeper refused the shutdown.");
}

/**
 * True only when `ps` shows this PID is the keeper of this folder: its title is
 * `Orvlet agent keeper <key>`. A generic keeper command line is not enough.
 */
export async function isAgentKeeperProcess(pid: number, key: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", String(pid)]);
    return stdout.trim() === `${AGENT_KEEPER_PROCESS_TITLE} ${key}`;
  } catch {
    return false;
  }
}

/**
 * Whether a keeper with the older generic title (`Orvlet agent keeper`, no key) is this record's
 * keeper: `lsof` shows it holds this record's socket path.
 */
async function holdsSocket(pid: number, socketPath: string | undefined): Promise<boolean> {
  if (!socketPath) return false;
  try {
    const { stdout: title } = await execFileAsync("ps", ["-o", "command=", "-p", String(pid)]);
    if (title.trim() !== AGENT_KEEPER_PROCESS_TITLE) return false;
    const { stdout } = await execFileAsync("lsof", ["-a", "-p", String(pid), "-U", "-F", "n"]);
    return stdout.split("\n").some((line) => line === `n${socketPath}`);
  } catch {
    return false;
  }
}

/** Process group and start time: the same PID later with another identity is a reused PID. */
async function processIdentity(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "pgid=,lstart=", "-p", String(pid)], { env: psStartTimeEnv() });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function parentPid(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "ppid=", "-p", String(pid)]);
    const value = Number.parseInt(stdout.trim(), 10);
    return Number.isInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone.
    }
  }
}

/**
 * Ends a keeper that does not answer: SIGTERM only when `ps` shows it is an agent keeper, then
 * SIGKILL if it is still alive after 3 s; the record and socket are removed either way.
 */
export async function endOrphanAgentKeeper(
  folder: string,
  record: Pick<AgentKeeperRecord, "keeperPid"> & {
    socketPath?: string;
    agentPid?: number;
    token?: string;
    startedAt?: number;
    agentExitedAt?: number;
  },
  verify: (pid: number) => Promise<boolean> = (pid) => isAgentKeeperProcess(pid, basename(folder)),
): Promise<boolean> {
  let signalled = false;
  // This record's keeper: its keyed title, or (an older keeper) the generic title and its socket.
  const confirm = async (pid: number) => (await verify(pid)) || (await holdsSocket(pid, record.socketPath));
  if (processIsAlive(record.keeperPid) && (await confirm(record.keeperPid))) {
    // The agent is ended too, but only when ps shows it is this keeper's child (checked before the
    // keeper is signalled; afterwards it would be reparented) and it is still the same process
    // (process group and start time) right before the kill.
    const agentIsChild =
      record.agentPid !== undefined && (await parentPid(record.agentPid)) === record.keeperPid;
    const agentIdentity = agentIsChild && record.agentPid !== undefined ? await processIdentity(record.agentPid) : undefined;
    try {
      process.kill(record.keeperPid, "SIGTERM");
      signalled = true;
    } catch {
      // Gone meanwhile.
    }
    const deadline = Date.now() + ORPHAN_TERM_GRACE_MS;
    while (processIsAlive(record.keeperPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (processIsAlive(record.keeperPid) && (await confirm(record.keeperPid))) {
      try {
        process.kill(record.keeperPid, "SIGKILL");
      } catch {
        // Gone meanwhile.
      }
    }
    if (
      agentIsChild &&
      record.agentPid !== undefined &&
      processIsAlive(record.agentPid) &&
      agentIdentity !== undefined &&
      (await processIdentity(record.agentPid)) === agentIdentity
    ) {
      killGroup(record.agentPid, "SIGKILL");
    } else if (
      record.agentPid !== undefined &&
      record.startedAt !== undefined &&
      record.agentExitedAt !== undefined &&
      !processIsAlive(record.agentPid)
    ) {
      // The agent is gone but members of its group may survive: end those that started while it ran.
      // Without the recorded exit time the sweep is skipped (uncertain).
      for (const pid of await survivingAgentGroupMembers(record.agentPid, record.startedAt, record.agentExitedAt)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone meanwhile.
        }
      }
    }
  }
  if (record.socketPath) await removeStaleSocket(record.socketPath);
  await removeAgentKeeperRecordIf(folder, record.token).catch(() => undefined);
  return signalled;
}

export interface EndAllAgentKeepersResult {
  ended: number;
  signalled: number;
  removed: number;
  /** Folders whose lock could not be taken in time; left for the next End all. */
  skipped: number;
  /** Folders whose ending failed for another reason. */
  failed: number;
  /** Kept agents still running afterwards (a record whose keeper or agent is alive). */
  stillRunning: number;
}

/**
 * End all: every kept agent is shut down through its socket. An orphan (no answer) is signalled
 * only when its PID is verified as an agent keeper; its record and socket are removed either way.
 */
export async function endAllAgentKeepers(
  home: string,
  options: { isKeeperProcess?: (pid: number, key: string) => Promise<boolean>; lockMaxWaitMs?: number } = {},
): Promise<EndAllAgentKeepersResult> {
  const isKeeper = options.isKeeperProcess ?? isAgentKeeperProcess;
  const result: EndAllAgentKeepersResult = { ended: 0, signalled: 0, removed: 0, skipped: 0, failed: 0, stillRunning: 0 };
  const lockMaxWaitMs = options.lockMaxWaitMs ?? AGENT_KEEPER_LOCK_WAIT_MS;
  const folders = await listAgentKeeperFolders(home);
  for (const folder of folders) {
    // The same lock as a start: End all never races a start of this task's keeper. A folder whose
    // lock cannot be taken in time is skipped; the others are still ended.
    try {
      await withFileLock(join(folder, AGENT_KEEPER_LOCK_FILE), () => endFolder(folder), { lockMaxWaitMs });
    } catch (error) {
      if (isOrvletFileLockTimeoutError(error)) result.skipped += 1;
      else result.failed += 1;
    }
  }
  // What is still running is reported to the user, so they know to try again.
  for (const folder of folders) {
    const read = await readAgentKeeperRecord(folder).catch(() => undefined);
    if (read?.kind === "record" && (processIsAlive(read.record.keeperPid) || processIsAlive(read.record.agentPid))) {
      result.stillRunning += 1;
    }
  }
  return result;

  async function endFolder(folder: string): Promise<void> {
    const verify = (pid: number) => isKeeper(pid, basename(folder));
    const read = await readAgentKeeperRecord(folder);
    if (read.kind !== "record") {
      if (read.kind === "unsafe") {
        // A record from an older Orvlet with a live keeper is an orphan to end, not only a file.
        if (read.orphan && (await endOrphanAgentKeeper(folder, read.orphan, verify))) result.signalled += 1;
        result.removed += 1;
      }
      return;
    }
    const record = read.record;
    try {
      await shutdownAgentKeeper(record);
      result.ended += 1;
      // The keeper removes its record once its agent has exited; wait for that (bounded).
      const deadline = Date.now() + ORPHAN_TERM_GRACE_MS + 2_000;
      while ((await readAgentKeeperRecord(folder)).kind === "record" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return;
    } catch {
      // Orphan: the keeper does not answer.
    }
    if (await endOrphanAgentKeeper(folder, record, verify)) result.signalled += 1;
    result.removed += 1;
  }
}

/** Test seam: the process identity used to detect reused PIDs. */
export const processIdentityForTest = processIdentity;
