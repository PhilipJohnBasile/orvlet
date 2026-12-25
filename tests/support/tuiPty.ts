// A real pseudo-terminal session of the built Orvlet TUI for acceptance tests: spawns the CLI bundle
// under node-pty in an isolated HOME (tests/support/headlessServer.ts), records everything the
// terminal received and lets a test type keys and wait for visible text. No model or network other
// than the scripted loopback model is used.
import xtermHeadless from "@xterm/headless";
import { spawn as spawnPty, type IPty } from "node-pty";
import { CLI_BUNDLE } from "./headlessServer.ts";

const { Terminal } = xtermHeadless;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][A-Z0-9]|\u001b[=>78]/gu;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

export interface TuiPty {
  /** Everything received so far, escape sequences removed. */
  text(): string;
  /** The rendered screen and scrollback as a terminal emulator shows them, one line per row. */
  screen(): string;
  /** Everything received so far, raw. */
  raw(): string;
  write(data: string): void;
  waitFor(pattern: RegExp, timeoutMs?: number, since?: number): Promise<void>;
  mark(): number;
  exited(): Promise<number | null>;
  kill(): void;
}

export function startTuiPty(options: { env: NodeJS.ProcessEnv; cwd: string; cols?: number; rows?: number; args?: string[] }): TuiPty {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...options.env, TERM: "xterm-256color", COLORTERM: "truecolor" })) {
    if (value !== undefined) env[key] = value;
  }
  const pty: IPty = spawnPty(process.execPath, [CLI_BUNDLE, ...(options.args ?? [])], {
    name: "xterm-256color",
    cols: options.cols ?? 140,
    rows: options.rows ?? 45,
    cwd: options.cwd,
    env,
  });
  const emulator = new Terminal({ cols: options.cols ?? 140, rows: options.rows ?? 45, scrollback: 5000, allowProposedApi: true });
  const screenLines = (): string => {
    const buffer = emulator.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < buffer.length; row += 1) lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
    return lines.join("\n");
  };
  let raw = "";
  let exitCode: number | null | undefined;
  const exitWaiters: Array<(code: number | null) => void> = [];
  pty.onData((data) => {
    raw += data;
    emulator.write(data);
  });
  pty.onExit(({ exitCode: code }) => {
    exitCode = code;
    for (const waiter of exitWaiters.splice(0)) waiter(code);
  });
  return {
    text: () => stripAnsi(raw),
    screen: () => screenLines(),
    raw: () => raw,
    write: (data) => pty.write(data),
    mark: () => screenLines().length,
    async waitFor(pattern, timeoutMs = 30_000, since = 0) {
      const started = Date.now();
      // The emulator write queue is asynchronous; an empty write flushes it.
      while (!pattern.test(screenLines().slice(since))) {
        if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${pattern}.\n${screenLines().slice(-3000)}`);
        await new Promise((done) => setTimeout(done, 100));
      }
    },
    exited: () => (exitCode !== undefined ? Promise.resolve(exitCode) : new Promise((done) => exitWaiters.push(done))),
    kill: () => {
      try {
        pty.kill();
      } catch {
        // Already gone.
      }
    },
  };
}
