/**
 * Phone terminals (row 3218, specs/remote-control.md, "Opt-in phone pages"): a shell in an allowed project,
 * opened from a paired phone that holds the Workspace page and the terminal scopes. Main starts the shell on a
 * pseudo-terminal supplied by the system `script` tool (no native module), keeps a bounded output buffer and
 * ends every shell when its device is revoked or loses the page, or when the listener stops. Electron-free.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

export const TERMINALS_PER_DEVICE = 5;
export const TERMINAL_BUFFER_BYTES = 256 * 1024;
export const TERMINAL_INPUT_MAX_BYTES = 4096;
const IDLE_CLOSE_MS = 30 * 60_000;

/** Variables that look like credentials never reach a phone-opened shell. */
const CREDENTIAL_VARIABLE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)/iu;

export function terminalEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || CREDENTIAL_VARIABLE.test(name)) continue;
    env[name] = value;
  }
  env.TERM = "xterm-256color";
  return env;
}

export type TerminalSpawn = (cwd: string) => ChildProcessWithoutNullStreams;

export const defaultTerminalSpawn: TerminalSpawn = (cwd) => {
  const shell = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/zsh";
  // `script` runs the shell on a pseudo-terminal, but it needs a real pipe on stdin (Node hands children a socket), so `cat` feeds it.
  const command = process.platform === "darwin" ? `exec cat | script -q /dev/null '${shell}' -i` : `exec cat | script -q -c '${shell} -i' /dev/null`;
  return spawn("/bin/sh", ["-c", command], { cwd, env: terminalEnvironment(process.env), stdio: ["pipe", "pipe", "pipe"] });
};

export interface Terminal {
  id: string;
  deviceId: string;
  projectId: string;
  child: ChildProcessWithoutNullStreams;
  /** Output kept so far, with the offset of its first byte. */
  buffer: Buffer;
  startOffset: number;
  exited: number | null | false;
  lastActive: number;
  waiters: Set<() => void>;
}

export function createPhoneTerminals(options: { spawnShell?: TerminalSpawn; now(): number }) {
  const spawnShell = options.spawnShell ?? defaultTerminalSpawn;
  const terminals = new Map<string, Terminal>();

  const wake = (terminal: Terminal) => {
    for (const resolve of [...terminal.waiters]) resolve();
  };
  const end = (terminal: Terminal) => {
    terminals.delete(terminal.id);
    if (terminal.exited === false) {
      try {
        terminal.child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    wake(terminal);
  };
  const sweep = () => {
    const now = options.now();
    for (const terminal of [...terminals.values()]) if (now - terminal.lastActive > IDLE_CLOSE_MS) end(terminal);
  };

  return {
    open(deviceId: string, projectId: string, cwd: string): { ok: true; id: string } | { ok: false; message: string } {
      sweep();
      if ([...terminals.values()].filter((terminal) => terminal.deviceId === deviceId).length >= TERMINALS_PER_DEVICE) {
        return { ok: false, message: `Close a terminal first: at most ${TERMINALS_PER_DEVICE} are open.` };
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawnShell(cwd);
      } catch {
        return { ok: false, message: "The Mac could not start a shell." };
      }
      const terminal: Terminal = { id: randomUUID(), deviceId, projectId, child, buffer: Buffer.alloc(0), startOffset: 0, exited: false, lastActive: options.now(), waiters: new Set() };
      const append = (chunk: Buffer) => {
        terminal.buffer = Buffer.concat([terminal.buffer, chunk]);
        if (terminal.buffer.length > TERMINAL_BUFFER_BYTES) {
          const drop = terminal.buffer.length - TERMINAL_BUFFER_BYTES;
          terminal.buffer = terminal.buffer.subarray(drop);
          terminal.startOffset += drop;
        }
        wake(terminal);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.once("exit", (code) => {
        terminal.exited = code;
        wake(terminal);
      });
      child.once("error", () => {
        terminal.exited = 1;
        wake(terminal);
      });
      terminals.set(terminal.id, terminal);
      return { ok: true, id: terminal.id };
    },
    owned(deviceId: string, id: string): Terminal | null {
      const terminal = terminals.get(id);
      return terminal && terminal.deviceId === deviceId ? terminal : null;
    },
    /** Output after `after` (bytes since the start), waiting up to `waitMs` when there is none yet. */
    async read(deviceId: string, id: string, after: number, waitMs: number, signal: AbortSignal): Promise<{ text: string; next: number; exited: boolean } | null> {
      const terminal = this.owned(deviceId, id);
      if (!terminal) return null;
      terminal.lastActive = options.now();
      const available = () => terminal.startOffset + terminal.buffer.length > after;
      if (!available() && terminal.exited === false && waitMs > 0) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            terminal.waiters.delete(done);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, waitMs);
          terminal.waiters.add(done);
          signal.addEventListener("abort", done, { once: true });
        });
      }
      const from = Math.max(after, terminal.startOffset);
      const slice = terminal.buffer.subarray(from - terminal.startOffset);
      return { text: slice.toString("utf8"), next: terminal.startOffset + terminal.buffer.length, exited: terminal.exited !== false };
    },
    write(deviceId: string, id: string, data: string): boolean {
      const terminal = this.owned(deviceId, id);
      if (!terminal || terminal.exited !== false) return false;
      const bytes = Buffer.from(data, "utf8");
      if (bytes.length === 0 || bytes.length > TERMINAL_INPUT_MAX_BYTES) return false;
      terminal.lastActive = options.now();
      terminal.child.stdin.write(bytes);
      return true;
    },
    close(deviceId: string, id: string): boolean {
      const terminal = this.owned(deviceId, id);
      if (!terminal) return false;
      end(terminal);
      return true;
    },
    closeDevice(deviceId: string): void {
      for (const terminal of [...terminals.values()]) if (terminal.deviceId === deviceId) end(terminal);
    },
    closeAll(): void {
      for (const terminal of [...terminals.values()]) end(terminal);
    },
    count: () => terminals.size,
  };
}
export type PhoneTerminals = ReturnType<typeof createPhoneTerminals>;
