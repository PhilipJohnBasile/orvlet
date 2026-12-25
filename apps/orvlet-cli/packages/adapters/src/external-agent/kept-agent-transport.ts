// A kept external agent (specs/external-agents.md, "Keep external agents running after quit"): the
// connection reaches the agent through its keeper's socket. The task's record is reused when its
// keeper answers; otherwise a new keeper starts the agent. Stopping only detaches: the keeper keeps
// the agent until its idle time ends, End all, or the agent exits.
import {
  attachAgentKeeper,
  endOrphanAgentKeeper,
  shutdownAgentKeeper,
  startAgentKeeperProcess,
  type AgentKeeperAttachment,
} from "@orvlet/shared/agent-keeper-control";
import {
  AGENT_KEEPER_CONTROL_PREFIX,
  AGENT_KEEPER_LOCK_FILE,
  AGENT_KEEPER_LOCK_WAIT_MS,
  agentKeeperFingerprint,
  agentKeeperFolder,
  ensurePrivateFolder,
  processIsAlive,
  readAgentKeeperRecord,
  type AgentKeeperRecord,
} from "@orvlet/shared/agent-keeper-record";
import { join } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import type {
  ExternalAgentExit,
  ExternalAgentProcessOptions,
  ExternalAgentTransport,
  ExternalAgentTransportFactory,
} from "./agent-process.js";

const DETACH_WAIT_MS = 2_000;
/** Waits before the attach retries (specs/external-agents.md, "Keep external agents running after quit"). */
const ATTACH_RETRY_DELAYS_MS = [200, 1_000];

export interface KeptAgentOptions {
  /** The desktop home whose `.orvlet/v2/run/agent-keepers` holds the records. */
  home: string;
  /** `agentKeeperKey` of the task binding. */
  key: string;
  agentId: string;
  keeperCommand: { file: string; args: string[] };
  keeperEnv: NodeJS.ProcessEnv;
  idleMinutes: number;
  /** The catalog entry's own environment variable names: the only env part of the fingerprint. */
  configuredEnvNames: readonly string[];
  /** Test seam. */
  idleMs?: number;
}

export function keptAgentTransport(kept: KeptAgentOptions): ExternalAgentTransportFactory {
  return (options) => new KeptAgentTransport(kept, options);
}

class KeptAgentTransport implements ExternalAgentTransport {
  private socket: AgentKeeperAttachment["socket"] | undefined;
  private queue: string[] = [];
  private exitInfo: ExternalAgentExit | undefined;
  private exitNotice: ExternalAgentExit | undefined;
  private stderr = "";
  private detaching = false;
  private agentPid: number | undefined;
  private readonly exitPromise: Promise<ExternalAgentExit>;
  private resolveExit!: (exit: ExternalAgentExit) => void;
  private readonly connecting: Promise<void>;

  constructor(
    private readonly kept: KeptAgentOptions,
    private readonly options: ExternalAgentProcessOptions,
  ) {
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.connecting = this.connect();
  }

  get pid(): number | undefined {
    return this.agentPid;
  }

  get hasExited(): boolean {
    return this.exitInfo !== undefined;
  }

  get exit(): ExternalAgentExit | undefined {
    return this.exitInfo;
  }

  stderrTail(maxChars = 800): string {
    return this.stderr.slice(-maxChars).trim();
  }

  isCommandNotFound(exit: ExternalAgentExit): boolean {
    if (exit.spawnErrorCode === "ENOENT") return true;
    return exit.code === 127 || (exit.code === 126 && /no such file|not found/iu.test(this.stderr));
  }

  write(line: string): void {
    if (this.exitInfo) throw new Error("The agent's input is closed.");
    if (this.socket) this.socket.write(line);
    else this.queue.push(line);
  }

  waitForExit(): Promise<ExternalAgentExit> {
    return this.exitPromise;
  }

  /** Detaches: the keeper keeps the agent. */
  async stop(): Promise<void> {
    this.detaching = true;
    await this.connecting;
    if (this.exitInfo) return;
    this.socket?.end();
    const timer = new Promise<void>((resolve) => {
      const handle = setTimeout(resolve, DETACH_WAIT_MS);
      handle.unref?.();
    });
    await Promise.race([this.exitPromise.then(() => undefined), timer]);
    if (!this.exitInfo) {
      this.socket?.destroy();
      this.finish({ code: 0, signal: null });
    }
  }

  private finish(exit: ExternalAgentExit): void {
    if (this.exitInfo) return;
    this.exitInfo = exit;
    this.resolveExit(exit);
    this.options.onExit(exit);
  }

  private async connect(): Promise<void> {
    try {
      const attachment = await this.attachOrStart();
      if (this.detaching) {
        attachment.socket.end();
        this.finish({ code: 0, signal: null });
        return;
      }
      this.agentPid = attachment.agentPid;
      this.socket = attachment.socket;
      let buffer = attachment.pending;
      const drain = () => {
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) this.receive(line);
          newline = buffer.indexOf("\n");
        }
      };
      attachment.socket.setEncoding("utf8");
      attachment.socket.on("data", (chunk: string) => {
        buffer += chunk;
        drain();
      });
      attachment.socket.on("error", () => undefined);
      attachment.socket.on("close", () =>
        this.finish(
          this.exitNotice ??
            (this.detaching ? { code: 0, signal: null } : { code: null, signal: null, spawnErrorCode: "EKEEPER" }),
        ),
      );
      drain();
      for (const line of this.queue.splice(0)) attachment.socket.write(line);
    } catch (error) {
      this.stderr = error instanceof Error ? error.message : String(error);
      this.finish({ code: null, signal: null, spawnErrorCode: "EKEEPER" });
    }
  }

  private receive(line: string): void {
    // Only the keeper writes control lines (the keeper drops agent lines with this prefix).
    if (line.startsWith(AGENT_KEEPER_CONTROL_PREFIX)) {
      try {
        const notice = JSON.parse(line.slice(AGENT_KEEPER_CONTROL_PREFIX.length)) as {
          orvletKeeper?: unknown;
          code?: number | null;
          signal?: NodeJS.Signals | null;
          spawnErrorCode?: string;
          stderrTail?: string;
        };
        if (notice.orvletKeeper === "exit") {
          this.stderr = typeof notice.stderrTail === "string" ? notice.stderrTail : this.stderr;
          this.exitNotice = {
            code: typeof notice.code === "number" ? notice.code : null,
            signal: typeof notice.signal === "string" ? notice.signal : null,
            ...(typeof notice.spawnErrorCode === "string" ? { spawnErrorCode: notice.spawnErrorCode } : {}),
          };
          return;
        }
      } catch {
        // A malformed control line is ignored.
      }
      return;
    }
    this.options.onStdout(`${line}\n`);
  }

  private async attachOrStart(): Promise<AgentKeeperAttachment> {
    const folder = agentKeeperFolder(this.kept.home, this.kept.key);
    // One start at a time per task binding, across Orvlet processes (specs/external-agents.md).
    await ensurePrivateFolder(folder);
    return withFileLock(join(folder, AGENT_KEEPER_LOCK_FILE), () => this.attachOrStartLocked(folder), {
      lockMaxWaitMs: AGENT_KEEPER_LOCK_WAIT_MS,
    });
  }

  private async attachOrStartLocked(folder: string): Promise<AgentKeeperAttachment> {
    const configuredEnv = Object.fromEntries(
      this.kept.configuredEnvNames.filter((name) => this.options.env[name] !== undefined).map((name) => [name, this.options.env[name]!]),
    );
    const fingerprint = agentKeeperFingerprint({ ...this.options, env: configuredEnv });
    const read = await readAgentKeeperRecord(folder);
    // A record an older Orvlet wrote: end its keeper (verified by ps) before anything else.
    if (read.kind === "unsafe" && read.orphan) await endOrphanAgentKeeper(folder, read.orphan);
    if (read.kind === "record") {
      if (read.record.fingerprint !== fingerprint) {
        // The command, arguments, folder or environment changed: end that agent, start this one.
        await this.endKeeper(folder, read.record);
      } else {
        const attached = await this.attachWithRetries(read.record);
        if (attached) return attached;
        // Still no answer: end it (verified by ps) before starting another, never two agents.
        await endOrphanAgentKeeper(folder, read.record);
      }
    }
    const started = await startAgentKeeperProcess({
      keeperCommand: this.kept.keeperCommand,
      keeperEnv: this.kept.keeperEnv,
      folder,
      command: this.options.command,
      args: this.options.args,
      cwd: this.options.cwd,
      env: this.options.env,
      agentId: this.kept.agentId,
      idleMinutes: this.kept.idleMinutes,
      fingerprint,
      ...(this.kept.idleMs ? { idleMs: this.kept.idleMs } : {}),
    });
    return attachAgentKeeper(started.socketPath, started.token);
  }

  private async attachWithRetries(record: AgentKeeperRecord): Promise<AgentKeeperAttachment | undefined> {
    for (const delay of [0, ...ATTACH_RETRY_DELAYS_MS]) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        return await attachAgentKeeper(record.socketPath, record.token);
      } catch (error) {
        // Another Orvlet process uses this agent: never start a second one for the same task.
        if (error instanceof Error && /Another Orvlet process/u.test(error.message)) throw error;
      }
    }
    return undefined;
  }

  private async endKeeper(folder: string, record: AgentKeeperRecord): Promise<void> {
    try {
      await shutdownAgentKeeper(record);
      const deadline = Date.now() + DETACH_WAIT_MS;
      while ((await readAgentKeeperRecord(folder)).kind === "record" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch {
      // Falls through: the keeper did not take the shutdown.
    }
    // Still there after the wait (or no answer): end it for sure before a new one starts.
    if ((await readAgentKeeperRecord(folder)).kind === "record" || processIsAlive(record.keeperPid)) {
      await endOrphanAgentKeeper(folder, record);
    }
  }
}
