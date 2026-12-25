/**
 * Shells on a Remote Files SFTP connection (specs/remote-files.md, "Remote terminal and resilient
 * connections"): persistent tmux/screen sessions that survive a dropped connection, OSC 7 folder
 * tracking, and `cd` from the file browser only while the shell is at its prompt.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { IPty } from "node-pty";
import { hasControlCharacters, type RemoteShellTransport } from "@orvlet/shared";
import type { ClientChannel, Client as SSHClient } from "ssh2";
import { execCapture, detectMultiplexer, multiplexerCommand, multiplexerKillCommand, shellQuote, shellSetupLine, extractOsc7Paths, type ShellMultiplexer } from "./remoteShellCommands.js";
import { Emitter, type Event } from "@orvlet/rpc";
import { resolveRemoteExitCode } from "../closeEvent.js";
import { moshLocale, moshServerStopCommand, openMoshServer, resolveMoshAddress, spawnMoshClient, type MoshClientPtyOptions } from "./moshTransport-v153-row-1255.js";

export { detectMultiplexer, execCapture, extractOsc7Paths, shellQuote, shellSetupLine, type ShellMultiplexer };
export type ShellStatus = "connected" | "reconnecting" | "reconnected" | "new-shell" | "failed";

export interface OpenShellOptions {
  cols: number;
  rows: number;
  cwd?: string;
  persistent: boolean;
  trackDirectory: boolean;
  transport?: RemoteShellTransport;
  moshClientPath?: string;
  moshServerPath?: string;
  moshHost?: string;
}

interface ShellState {
  id: string;
  sessionId: string;
  options: OpenShellOptions;
  multiplexer: ShellMultiplexer;
  name: string;
  channel: ClientChannel | null;
  moshPty: IPty | null;
  moshStartup: AbortController | null;
  moshServerPid: number | null;
  generation: number;
  atPrompt: boolean;
  /** Per-shell random token carried by trusted folder reports. */
  token: string;
  cwd: string | null;
  closing: boolean;
  pending: string;
  data: Emitter<string>;
  exit: Emitter<number>;
  cwdEmitter: Emitter<string>;
  status: Emitter<ShellStatus>;
}

function openChannel(client: SSHClient, shell: ShellState): Promise<ClientChannel> {
  const pty = { term: "xterm-256color", cols: shell.options.cols, rows: shell.options.rows };
  return new Promise((resolve, reject) => {
    if (shell.multiplexer) {
      client.exec(multiplexerCommand(shell.multiplexer, shell.name), { pty }, (error, channel) => (error ? reject(error) : resolve(channel)));
    } else {
      client.shell(pty, (error, channel) => (error ? reject(error) : resolve(channel)));
    }
  });
}

export class RemoteShells {
  private readonly shells = new Map<string, ShellState>();
  private readonly generations = new Map<string, number>();
  /** Remote cleanups for Mosh terminals that ended while their session had no SSH connection. */
  private readonly pendingRemoteCleanup = new Map<string, Array<(client: SSHClient) => Promise<void>>>();

  /**
   * @param clientFor The session's current SSH connection, or null while it is reconnecting. It is
   * used to stop the remote Mosh server and multiplexer session of a terminal that ends on its own.
   */
  constructor(
    private readonly startMoshClient: (options: MoshClientPtyOptions) => Promise<IPty> = spawnMoshClient,
    private readonly clientFor: (sessionId: string) => SSHClient | null = () => null,
  ) {}

  /** The session's connection ended: shells wait for `reattach`. */
  connectionLost(sessionId: string): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
    for (const shell of this.shells.values()) {
      if (shell.sessionId === sessionId) {
        if (shell.options.transport === "mosh") continue;
        shell.channel = null;
        shell.status.fire("reconnecting");
      }
    }
  }

  async open(client: SSHClient, sessionId: string, options: OpenShellOptions): Promise<{ id: string; multiplexer: ShellMultiplexer; transport: RemoteShellTransport }> {
    const id = randomUUID();
    const multiplexer = options.persistent ? await detectMultiplexer(client) : null;
    const shell: ShellState = {
      id,
      sessionId,
      options,
      multiplexer,
      name: `orvlet-${id.slice(0, 8)}`,
      token: randomBytes(16).toString("hex"),
      channel: null,
      moshPty: null,
      moshStartup: null,
      moshServerPid: null,
      generation: this.generations.get(sessionId) ?? 0,
      atPrompt: false,
      cwd: null,
      closing: false,
      pending: "",
      data: new Emitter<string>(),
      exit: new Emitter<number>(),
      cwdEmitter: new Emitter<string>(),
      status: new Emitter<ShellStatus>(),
    };
    this.shells.set(id, shell);
    try {
      if (options.transport === "mosh") await this.attachMosh(client, shell);
      else await this.attach(client, shell, true);
    } catch (error) {
      // A Mosh start that failed after the server detached (for example, the client did not spawn)
      // would otherwise leave that server for its one-week timeout. `close` stops it itself.
      if (options.transport === "mosh" && shell.moshServerPid !== null && !shell.closing) {
        await this.stopRemoteMosh(client, shell);
      }
      this.finish(shell, 1);
      throw error;
    }
    return { id, multiplexer, transport: options.transport ?? "ssh" };
  }

  private async attachMosh(client: SSHClient, shell: ShellState): Promise<void> {
    const clientPath = shell.options.moshClientPath;
    const serverPath = shell.options.moshServerPath;
    const configuredHost = shell.options.moshHost;
    if (!clientPath || !serverPath || !configuredHost) throw new Error("Mosh needs an installed local client and a server Mosh installation.");
    if (!serverPath.startsWith("/") || hasControlCharacters(serverPath)) throw new Error("The server Mosh client path is invalid.");
    const host = await resolveMoshAddress(configuredHost);
    this.assertMoshShellOpen(shell);
    const commandShell = shell.multiplexer
      ? multiplexerCommand(shell.multiplexer, shell.name)
      : 'exec "${SHELL:-/bin/sh}" -l';
    const setupParts = [
      ...(shell.options.cwd && !hasControlCharacters(shell.options.cwd) ? [`cd -- ${shellQuote(shell.options.cwd)}`] : []),
      commandShell,
    ];
    const remoteShell = `sh -lc ${shellQuote(setupParts.join("; "))}`;
    const locale = moshLocale();
    const command = `MOSH_SERVER_NETWORK_TMOUT=604800 ${shellQuote(serverPath)} new -s -c 256 -l ${shellQuote(`LC_ALL=${locale}`)} -- ${remoteShell}`;
    const startup = new AbortController();
    shell.moshStartup = startup;
    let connection: Awaited<ReturnType<typeof openMoshServer>>;
    try {
      connection = await openMoshServer(client, command, { signal: startup.signal });
    } finally {
      if (shell.moshStartup === startup) shell.moshStartup = null;
    }
    shell.moshServerPid = connection.serverPid ?? null;
    this.assertMoshShellOpen(shell);
    const pty = await this.startMoshClient({
      clientPath,
      host,
      port: connection.port,
      key: connection.key,
      cols: shell.options.cols,
      rows: shell.options.rows,
      locale,
    });
    if (!this.shells.has(shell.id) || shell.closing) {
      pty.kill();
      throw new Error("The terminal closed while starting Mosh.");
    }
    shell.moshPty = pty;
    let sentSetup = false;
    pty.onData((text) => {
      if (shell.moshPty !== pty) return;
      this.consumeOutput(shell, text);
      if (sentSetup) return;
      sentSetup = true;
      const setup = shellSetupLine({ token: shell.token, trackDirectory: shell.options.trackDirectory });
      if (setup) pty.write(setup);
    });
    pty.onExit(({ exitCode }) => {
      if (shell.moshPty !== pty) return;
      shell.moshPty = null;
      // mosh-client ended without `close` (the remote shell exited, or the client crashed or was
      // killed). Nothing can resume this session (its key is gone), so stop its detached server and
      // multiplexer session now instead of leaving them for the one-week network timeout.
      if (!shell.closing && this.shells.has(shell.id)) this.cleanUpEndedMosh(shell);
      this.finish(shell, exitCode);
    });
  }

  private cleanUpEndedMosh(shell: ShellState): void {
    if (shell.moshServerPid === null && !shell.multiplexer) return;
    const client = this.clientFor(shell.sessionId);
    if (client) void this.stopRemoteMosh(client, shell);
    else this.queueRemoteCleanup(shell);
  }

  /** Runs on the session's next SSH connection (reattach), or is dropped when the session closes. */
  private queueRemoteCleanup(shell: ShellState): void {
    if (shell.moshServerPid === null && !shell.multiplexer) return;
    const cleanup = (client: SSHClient) => this.stopRemoteMosh(client, shell);
    const queued = this.pendingRemoteCleanup.get(shell.sessionId) ?? [];
    queued.push(cleanup);
    this.pendingRemoteCleanup.set(shell.sessionId, queued);
  }

  private async runPendingRemoteCleanup(client: SSHClient | null, sessionId: string): Promise<void> {
    const queued = this.pendingRemoteCleanup.get(sessionId);
    this.pendingRemoteCleanup.delete(sessionId);
    if (!queued || !client) return;
    for (const cleanup of queued) await cleanup(client);
  }

  /** Best-effort, bounded: stops the shell's detached mosh-server and its tmux/screen session. */
  private async stopRemoteMosh(client: SSHClient, shell: ShellState): Promise<void> {
    const bounds = { timeoutMs: 2_000, maxBytes: 4 * 1024 };
    const pid = shell.moshServerPid;
    shell.moshServerPid = null;
    if (pid !== null) {
      // The client's SIGHUP asks the server to shut down over UDP; this also ends a server whose
      // client could not reach it, instead of leaving it for its one-week network timeout.
      await execCapture(client, moshServerStopCommand(pid), bounds).catch(() => undefined);
    }
    if (shell.multiplexer) await execCapture(client, multiplexerKillCommand(shell.multiplexer, shell.name), bounds).catch(() => undefined);
  }

  private assertMoshShellOpen(shell: ShellState): void {
    if (!this.shells.has(shell.id) || shell.closing) throw new Error("The terminal closed while starting Mosh.");
  }

  private async attach(client: SSHClient, shell: ShellState, fresh: boolean): Promise<void> {
    const channel = await openChannel(client, shell);
    shell.channel = channel;
    shell.generation = this.generations.get(shell.sessionId) ?? 0;
    const generation = shell.generation;
    let exitCode: number | null = null;
    const onData = (chunk: Buffer) => this.consumeOutput(shell, chunk.toString("utf8"));
    channel.on("data", onData);
    channel.stderr.on("data", onData);
    channel.on("exit", (code: number | null, signal?: string) => {
      exitCode = resolveRemoteExitCode(code, signal);
    });
    channel.on("close", (code?: number | null, signal?: string) => {
      if (shell.channel !== channel) return;
      setTimeout(() => {
        // A dropped connection closes channels too; only a shell that ended on its own exits.
        if (shell.channel !== channel) return;
        if (exitCode === null && (this.generations.get(shell.sessionId) ?? 0) !== generation) return;
        this.finish(shell, exitCode ?? resolveRemoteExitCode(code, signal));
      }, 300);
    });
    if (fresh || !shell.multiplexer) {
      const setup = shellSetupLine({ token: shell.token, trackDirectory: shell.options.trackDirectory, ...(fresh && shell.options.cwd ? { cwd: shell.options.cwd } : shell.cwd ? { cwd: shell.cwd } : {}) });
      if (setup) channel.write(setup);
    }
  }

  private consumeOutput(shell: ShellState, text: string): void {
    shell.data.fire(text);
    if (!shell.options.trackDirectory) return;
    // Keep an unterminated sequence so one split across chunks is still found.
    const combined = shell.pending + text;
    const lastStart = combined.lastIndexOf("\x1b]7;");
    const tail = lastStart >= 0 ? combined.slice(lastStart) : "";
    // oxlint-disable-next-line eslint(no-control-regex)
    const unterminated = lastStart >= 0 && !/\x07|\x1b\\/u.test(tail);
    shell.pending = unterminated ? tail.slice(0, 4096) : "";
    for (const path of extractOsc7Paths(unterminated ? combined.slice(0, lastStart) : combined, shell.token)) {
      shell.atPrompt = true;
      if (path !== shell.cwd) {
        shell.cwd = path;
        shell.cwdEmitter.fire(path);
      }
    }
  }

  private finish(shell: ShellState, code: number): void {
    if (!this.shells.has(shell.id)) return;
    this.shells.delete(shell.id);
    shell.moshPty?.kill();
    shell.moshPty = null;
    shell.exit.fire(code);
    shell.data.dispose();
    shell.exit.dispose();
    shell.cwdEmitter.dispose();
    shell.status.dispose();
  }

  /** After a reconnect: reattach persistent shells, restart plain ones. */
  async reattach(client: SSHClient, sessionId: string): Promise<void> {
    await this.runPendingRemoteCleanup(client, sessionId);
    for (const shell of Array.from(this.shells.values())) {
      if (shell.sessionId !== sessionId) continue;
      if (shell.options.transport === "mosh") continue;
      try {
        await this.attach(client, shell, false);
        if (shell.multiplexer) {
          shell.status.fire("reconnected");
        } else {
          shell.data.fire("\r\n[Connection restored. The previous shell ended with the connection; this is a new shell.]\r\n");
          shell.status.fire("new-shell");
        }
      } catch (error) {
        shell.data.fire(`\r\n[Could not reopen the shell: ${error instanceof Error ? error.message : String(error)}]\r\n`);
        this.finish(shell, 1);
      }
    }
  }

  sessionFailed(sessionId: string, reason: string): void {
    for (const shell of Array.from(this.shells.values())) {
      if (shell.sessionId !== sessionId) continue;
      if (shell.options.transport === "mosh") continue;
      shell.data.fire(`\r\n[Connection lost: ${reason}]\r\n`);
      shell.status.fire("failed");
      this.finish(shell, 1);
    }
  }

  sessionIdOf(id: string): string | undefined {
    return this.shells.get(id)?.sessionId;
  }

  private require(id: string): ShellState {
    const shell = this.shells.get(id);
    if (!shell) throw new Error("This terminal has ended.");
    return shell;
  }

  write(id: string, data: string): void {
    const shell = this.require(id);
    shell.atPrompt = false;
    if (shell.moshPty) shell.moshPty.write(data);
    else shell.channel?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const shell = this.require(id);
    shell.options = { ...shell.options, cols, rows };
    if (shell.moshPty) shell.moshPty.resize(cols, rows);
    else shell.channel?.setWindow(rows, cols, 0, 0);
  }

  /** Types `cd` only while the shell is at its prompt; returns whether it was sent. */
  changeDirectory(id: string, path: string): boolean {
    const shell = this.require(id);
    if (!shell.options.trackDirectory || !shell.atPrompt || (!shell.channel && !shell.moshPty) || path === shell.cwd) return false;
    // Quoting does not stop control characters (Ctrl-C, CR) from acting on the line editor.
    if (hasControlCharacters(path)) return false;
    shell.atPrompt = false;
    const command = ` cd -- ${shellQuote(path)}\n`;
    if (shell.moshPty) shell.moshPty.write(command);
    else shell.channel!.write(command);
    return true;
  }

  async close(client: SSHClient | null, id: string): Promise<void> {
    const shell = this.shells.get(id);
    if (!shell) return;
    shell.closing = true;
    shell.moshStartup?.abort();
    shell.moshStartup = null;
    if (shell.options.transport === "mosh") {
      const pty = shell.moshPty;
      shell.moshPty = null;
      pty?.kill();
    }
    if (shell.options.transport === "mosh") {
      if (client) await this.stopRemoteMosh(client, shell);
      else this.queueRemoteCleanup(shell);
    } else if (shell.multiplexer && client) {
      await execCapture(client, multiplexerKillCommand(shell.multiplexer, shell.name)).catch(() => undefined);
    }
    shell.channel?.close();
    shell.moshPty?.kill();
    shell.moshPty = null;
    this.finish(shell, 0);
  }

  async closeSession(client: SSHClient | null, sessionId: string): Promise<void> {
    for (const shell of Array.from(this.shells.values())) {
      if (shell.sessionId === sessionId) await this.close(client, shell.id);
    }
    await this.runPendingRemoteCleanup(client, sessionId);
  }

  onData(id: string): Event<string> {
    return this.require(id).data.event;
  }
  onExit(id: string): Event<number> {
    return this.require(id).exit.event;
  }
  onCwd(id: string): Event<string> {
    return this.require(id).cwdEmitter.event;
  }
  onStatus(id: string): Event<ShellStatus> {
    return this.require(id).status.event;
  }
}
