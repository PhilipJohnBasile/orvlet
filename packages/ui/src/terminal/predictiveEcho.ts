// Predictive local echo for high-latency remote terminals (specs/predictive-local-echo.md, row 2390).
// Typing over SSH is acknowledged locally at once; the remote shell's echo is then recognised and
// not drawn twice. A mismatch (a redraw, an error, a different line editor) erases the unconfirmed
// characters before the real output is shown. Pure except for the two callbacks.
//
// Control input is never predicted. Enter keeps the pending characters (the remote echo is still
// coming); Backspace and other control keys discard them. Password prompts are excluded by the
// caller through `isActive`.

export interface PredictiveEchoOptions {
  write: (text: string) => void;
  /** The cursor column, so predictions that wrapped or moved are not erased over other text. */
  cursorX: () => number;
  isActive: () => boolean;
}

export interface PredictiveEcho {
  /** Echoes printable input locally and remembers it for reconciliation. */
  input(data: string): void;
  /** Returns the output to draw: the echo of confirmed predictions is removed. */
  output(data: string): string;
  /** Drops unconfirmed predictions from the screen. */
  discard(): void;
  readonly pending: string;
}

function printable(data: string): boolean {
  return [...data].every((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code >= 0x20 && code !== 0x7f && code !== 0x9b;
  });
}

export function createPredictiveEcho(options: PredictiveEchoOptions): PredictiveEcho {
  let pending = "";
  const discard = () => {
    if (!pending) return;
    const count = pending.length;
    pending = "";
    if (options.cursorX() < count) return;
    options.write(`${"\b".repeat(count)}${" ".repeat(count)}${"\b".repeat(count)}`);
  };
  return {
    get pending() {
      return pending;
    },
    input(data: string) {
      if (!data || !options.isActive()) return;
      if (data === "\r" || data === "\n") return;
      if (!printable(data)) {
        discard();
        return;
      }
      pending += data;
      options.write(data);
    },
    output(data: string): string {
      if (!pending || !data) return data;
      let index = 0;
      while (index < data.length && pending) {
        if (data[index] !== pending[0]) {
          discard();
          return data.slice(index);
        }
        pending = pending.slice(1);
        index += 1;
      }
      return data.slice(index);
    },
    discard,
  };
}

/** Programs that carry typing to a remote shell; predictive echo applies only while one runs. */
export const REMOTE_TERMINAL_PROGRAMS: ReadonlySet<string> = new Set([
  "ssh",
  "mosh",
  "mosh-client",
  "autossh",
  "sshpass",
]);

export function isRemoteTerminalProgram(name: string | null | undefined): boolean {
  const base = (name ?? "").trim().split("/").pop()?.toLowerCase() ?? "";
  return REMOTE_TERMINAL_PROGRAMS.has(base);
}

/** True when a shell command line starts ssh/mosh (including through sudo). */
export function isRemoteTerminalCommand(command: string): boolean {
  const words = command.trim().split(/\s+/u).filter(Boolean);
  while (words[0] === "sudo" || words[0] === "env") {
    words.shift();
    while (words[0]?.startsWith("-")) {
      const option = words.shift();
      if (option && ["-u", "--user", "-g", "--group", "-p", "--prompt"].includes(option)) words.shift();
    }
    while (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0] ?? "")) words.shift();
  }
  const program = words[0]?.split("/").pop()?.toLowerCase() ?? "";
  return REMOTE_TERMINAL_PROGRAMS.has(program);
}
