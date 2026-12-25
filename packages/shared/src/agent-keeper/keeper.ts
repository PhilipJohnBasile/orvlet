// The agent keeper (specs/external-agents.md, "Keep external agents running after quit"): keeps one
// external ACP agent alive across an Orvlet restart. It starts the agent in its own process group
// behind the parent-death watchdog, lets exactly one authenticated client attach over a private
// Unix socket and relays ACP lines both ways. While no client is attached it answers the agent's
// requests with an error (nothing is approved without the user) and drops notifications. It ends
// the agent and itself on `shutdown`, after its idle time without a client, or when the agent exits.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmod } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "../parent-death-watchdog.js";
import {
  AGENT_KEEPER_CONTROL_PREFIX,
  AGENT_KEEPER_PROTOCOL_VERSION,
  agentKeeperSocketPath,
  ensurePrivateFolder,
  removeAgentKeeperRecord,
  removeStaleSocket,
  writeAgentKeeperRecord,
  type AgentKeeperRecord,
} from "./record.js";
import { survivingAgentGroupMembers } from "./process-group.js";

function signalEach(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone meanwhile.
    }
  }
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const FIRST_LINE_TIMEOUT_MS = 5_000;
const STOP_GRACE_MS = 3_000;
/** Grace for what is left of the agent's group after the agent itself has gone. */
const GROUP_GRACE_MS = 1_000;
const STDERR_TAIL_CHARS = 4_096;
export const AGENT_KEEPER_NOT_ATTACHED_CODE = -32000;

/** The keeper's configuration: the first line on its stdin (never argv or the environment). */
export interface AgentKeeperConfig {
  folder: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  token: string;
  agentId: string;
  idleMinutes: number;
  /** `agentKeeperFingerprint` of the agent, computed by the starter (configured environment only). */
  fingerprint: string;
  /** Test seam: milliseconds instead of minutes. */
  idleMs?: number;
}

export interface AgentKeeperHandle {
  socketPath: string;
  agentPid: number;
  /** Resolves with the exit code once the keeper has ended. */
  done: Promise<number>;
  /** Ends the agent's process group and the keeper (SIGTERM to the keeper does this too). */
  shutdown(): Promise<void>;
}

function sameToken(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function lineReader(onLine: (line: string) => void, onOverflow: () => void) {
  let buffer = "";
  return (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onLine(line);
      newline = buffer.indexOf("\n");
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = "";
      onOverflow();
    }
  };
}

interface JsonRpcShape {
  id?: string | number | null;
  method?: unknown;
  result?: unknown;
}

function parse(line: string): JsonRpcShape | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRpcShape) : undefined;
  } catch {
    return undefined;
  }
}

function idKey(id: unknown): string | undefined {
  return typeof id === "string" || typeof id === "number" ? JSON.stringify(id) : undefined;
}

export async function startAgentKeeper(config: AgentKeeperConfig): Promise<AgentKeeperHandle> {
  await ensurePrivateFolder(config.folder);
  const socketPath = await agentKeeperSocketPath(config.folder);
  await removeStaleSocket(socketPath);

  const launch = wrapWithParentDeathWatchdog(config.command, config.args, { platform: process.platform });
  // Taken before the spawn: every member of the agent's process group starts at or after this.
  const agentStartedAt = Date.now();
  const agent: ChildProcess = spawn(launch.file, [...launch.args], {
    cwd: config.cwd,
    env: config.env,
    detached: true,
    stdio: (launch.wrapped ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) : ["pipe", "pipe", "pipe"]) as never,
    windowsHide: true,
  });
  if (launch.wrapped) attachParentDeathWatchdog(agent);
  let stderr = "";
  agent.stderr?.setEncoding("utf8");
  agent.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
  });
  agent.stdin?.on("error", () => undefined);

  let client: Socket | undefined;
  /** Requests the current client sent (their answers go to it). */
  let clientRequests = new Set<string>();
  /** Requests the agent sent to the current client and that are not answered yet. */
  let agentRequests = new Map<string, unknown>();
  const initializeIds = new Set<string>();
  let initializeResult: unknown;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let ending = false;
  let record: AgentKeeperRecord | undefined;
  let agentExitedAt: number | undefined;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const toAgent = (message: unknown) => {
    try {
      agent.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The agent is gone; its exit ends the keeper.
    }
  };
  const refuse = (id: unknown) =>
    toAgent({ jsonrpc: "2.0", id, error: { code: AGENT_KEEPER_NOT_ATTACHED_CODE, message: "Orvlet is not attached" } });

  const signalAgent = (signal: NodeJS.Signals) => {
    const pid = agent.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        agent.kill(signal);
      } catch {
        // Already gone.
      }
    }
  };

  const idleMs = config.idleMs ?? config.idleMinutes * 60_000;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => void end(0), idleMs);
  };

  let server: Server;
  const end = async (code: number) => {
    if (ending) return;
    ending = true;
    if (idleTimer) clearTimeout(idleTimer);
    client?.destroy();
    server.close();
    if (agent.exitCode === null && agent.signalCode === null) {
      try {
        agent.stdin?.end();
      } catch {
        // Closed already.
      }
      signalAgent("SIGTERM");
      const exited = new Promise<void>((resolve) => agent.once("exit", () => resolve()));
      const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), STOP_GRACE_MS));
      if ((await Promise.race([exited, timer])) === "timeout") signalAgent("SIGKILL");
    } else if (record && agentExitedAt !== undefined) {
      // The agent exited by itself: note when, so End all can bound a later sweep of its group.
      await writeAgentKeeperRecord(config.folder, { ...record, agentExitedAt }).catch(() => undefined);
    }
    // What is left of the agent's group now that the agent is reaped: only members that started
    // between its start and exit are signalled, one by one (never kill(-pid): the group ID could
    // belong to a reused group once the agent is gone).
    const agentPid = agent.pid;
    if (agentPid !== undefined) {
      const exitedAt = agentExitedAt ?? Date.now();
      const members = () => survivingAgentGroupMembers(agentPid, agentStartedAt, exitedAt);
      let left = await members();
      if (left.length > 0) {
        signalEach(left, "SIGTERM");
        const deadline = Date.now() + GROUP_GRACE_MS;
        while ((left = await members()).length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
        signalEach(left, "SIGKILL");
      }
    }
    await removeStaleSocket(socketPath);
    await removeAgentKeeperRecord(config.folder).catch(() => undefined);
    resolveDone(code);
  };

  const detach = () => {
    client = undefined;
    clientRequests = new Set();
    // The agent must not wait for answers from a client that left: refuse them (fail closed).
    for (const id of agentRequests.values()) refuse(id);
    agentRequests = new Map();
    armIdle();
  };

  agent.stdout?.on(
    "data",
    lineReader(
      (line) => {
        // Only the keeper speaks with the control prefix; an agent line that uses it is dropped.
        if (line.startsWith(AGENT_KEEPER_CONTROL_PREFIX)) return;
        const message = parse(line);
        const key = idKey(message?.id);
        if (message && key !== undefined && typeof message.method !== "string") {
          // A response: remember initialize, forward only answers to the current client's requests.
          if (initializeIds.delete(key) && initializeResult === undefined && message.result !== undefined) {
            initializeResult = message.result;
          }
          if (client && clientRequests.delete(key)) client.write(`${line}\n`);
          return;
        }
        if (!client) {
          if (message && key !== undefined) refuse(message.id);
          return;
        }
        if (message && key !== undefined) agentRequests.set(key, message.id);
        client.write(`${line}\n`);
      },
      () => undefined,
    ),
  );

  agent.on("exit", (code, signal) => {
    agentExitedAt ??= Date.now();
    client?.write(
      `${AGENT_KEEPER_CONTROL_PREFIX}${JSON.stringify({ orvletKeeper: "exit", code, signal, stderrTail: stderr.slice(-800) })}\n`,
    );
    void end(0);
  });
  agent.on("error", (error: NodeJS.ErrnoException) => {
    client?.write(
      `${AGENT_KEEPER_CONTROL_PREFIX}${JSON.stringify({ orvletKeeper: "exit", code: null, signal: null, spawnErrorCode: error.code ?? "EUNKNOWN" })}\n`,
    );
    void end(1);
  });

  const fromClient = (line: string) => {
    const message = parse(line);
    const key = idKey(message?.id);
    if (message && key !== undefined && typeof message.method === "string") {
      if (message.method === "initialize" && initializeResult !== undefined) {
        // The agent is initialized once per process; a later client gets the first answer.
        client?.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: initializeResult })}\n`);
        return;
      }
      if (message.method === "initialize") initializeIds.add(key);
      clientRequests.add(key);
    } else if (message && key !== undefined) {
      agentRequests.delete(key);
    }
    try {
      agent.stdin?.write(`${line}\n`);
    } catch {
      // The agent is gone.
    }
  };

  server = createServer((socket) => {
    socket.setEncoding("utf8");
    let authenticated = false;
    const firstLineTimer = setTimeout(() => socket.destroy(), FIRST_LINE_TIMEOUT_MS);
    const read = lineReader(
      (line) => {
        if (authenticated) {
          fromClient(line);
          return;
        }
        clearTimeout(firstLineTimer);
        const hello = parse(line) as { type?: unknown; version?: unknown; token?: unknown } | undefined;
        if (!hello || hello.version !== AGENT_KEEPER_PROTOCOL_VERSION || typeof hello.token !== "string" || !sameToken(hello.token, config.token)) {
          socket.destroy();
          return;
        }
        if (hello.type === "shutdown") {
          socket.end(`${JSON.stringify({ type: "ending" })}\n`);
          void end(0);
          return;
        }
        if (hello.type !== "attach") {
          socket.destroy();
          return;
        }
        if (client) {
          socket.end(`${JSON.stringify({ type: "busy" })}\n`);
          return;
        }
        authenticated = true;
        client = socket;
        if (idleTimer) clearTimeout(idleTimer);
        socket.write(`${JSON.stringify({ type: "attached", agentPid: agent.pid })}\n`);
        socket.on("close", () => {
          if (client === socket) detach();
        });
      },
      () => socket.destroy(),
    );
    socket.on("data", read);
    socket.on("error", () => undefined);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  await chmod(socketPath, 0o600);
  if (agent.pid === undefined) {
    await end(1);
    throw new Error("The agent could not be started.");
  }
  const written: AgentKeeperRecord = {
    version: 1,
    kind: "external-agent",
    keeperPid: process.pid,
    agentPid: agent.pid,
    socketPath,
    token: config.token,
    agentId: config.agentId,
    startedAt: agentStartedAt,
    idleMinutes: config.idleMinutes,
    fingerprint: config.fingerprint,
  };
  await writeAgentKeeperRecord(config.folder, written);
  record = written;
  armIdle();
  return { socketPath, agentPid: agent.pid, done, shutdown: () => end(0) };
}
