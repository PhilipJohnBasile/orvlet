/**
 * Shell commands and terminal-output parsing for Remote Files shells (specs/remote-files.md,
 * "Remote terminal and resilient connections"): quoting, the OSC 7 prompt hook, bounded SSH exec
 * capture and the tmux/screen commands. `RemoteShells` owns the shell state.
 */
import { hasControlCharacters } from "@orvlet/shared";
import type { Client as SSHClient } from "ssh2";

export type ShellMultiplexer = "tmux" | "screen" | null;

// OSC 7 is an escape sequence, so the pattern has to match control characters.
// oxlint-disable-next-line eslint(no-control-regex)
const OSC7 = /\x1b\]7;file:\/\/([^/\x07\x1b]*)([^\x07\x1b]*)(?:\x07|\x1b\\)/gu;

/** Single-quotes a value for POSIX shells. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

/**
 * The line typed into a new shell: installs the OSC 7 hook (zsh/bash) and optionally changes folder.
 * The hook puts `orvlet-<token>` in the report's host field, so only reports from this hook are
 * trusted (a program printing OSC 7 cannot know the per-shell token).
 */
export function shellSetupLine(options: { trackDirectory: boolean; cwd?: string; token: string }): string {
  if (!/^[0-9a-f]{16,64}$/u.test(options.token)) throw new Error("Invalid shell token");
  const parts: string[] = [];
  const host = `orvlet-${options.token}`;
  if (options.trackDirectory) {
    parts.push(
      // Inside screen or tmux the report is wrapped in a DCS passthrough, or the multiplexer drops it.
      `__orvlet_osc7() { if [ -n "\${TMUX:-}" ]; then printf '\\033Ptmux;\\033\\033]7;file://%s%s\\007\\033\\\\' "${host}" "$PWD"; elif [ -n "\${STY:-}" ]; then printf '\\033P\\033]7;file://%s%s\\007\\033\\\\' "${host}" "$PWD"; else printf '\\033]7;file://%s%s\\007' "${host}" "$PWD"; fi; }`,
      `if [ -n "\${ZSH_VERSION:-}" ]; then precmd_functions+=(__orvlet_osc7); elif [ -n "\${BASH_VERSION:-}" ]; then PROMPT_COMMAND="__orvlet_osc7\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"; fi`,
    );
  }
  // A folder name with control characters could drive the line editor; never type one.
  const cwd = options.cwd?.trim();
  if (cwd && !hasControlCharacters(cwd)) parts.push(`cd -- ${shellQuote(cwd)}`);
  if (parts.length === 0) return "";
  // Leading space keeps it out of history where HIST_IGNORE_SPACE / ignorespace is set.
  return ` ${parts.join("; ")}; clear\n`;
}

/** Extracts OSC 7 folder reports from terminal output (percent-encoded paths are decoded). */
export function extractOsc7Paths(text: string, token?: string): string[] {
  const paths: string[] = [];
  for (const match of text.matchAll(OSC7)) {
    // With a token, only reports from Orvlet's own prompt hook count.
    if (token !== undefined && match[1] !== `orvlet-${token}`) continue;
    const raw = match[2] ?? "";
    try {
      paths.push(decodeURIComponent(raw));
    } catch {
      paths.push(raw);
    }
  }
  return paths;
}

/** Runs a command and captures stdout; optional bounds stop reading and close the channel. */
export function execCapture(client: SSHClient, command: string, bounds: { timeoutMs?: number; maxBytes?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, channel) => {
      if (error) return reject(error);
      let output = "";
      let settled = false;
      const timer = bounds.timeoutMs
        ? setTimeout(() => {
            settled = true;
            channel.close();
            reject(new Error(`The server did not finish \`${command}\` within ${bounds.timeoutMs! / 1000} seconds.`));
          }, bounds.timeoutMs)
        : null;
      channel.on("data", (chunk: Buffer) => {
        if (settled) return;
        output += chunk.toString("utf8");
        if (bounds.maxBytes !== undefined && output.length > bounds.maxBytes) {
          output = output.slice(0, bounds.maxBytes);
          settled = true;
          if (timer) clearTimeout(timer);
          channel.close();
          resolve(output);
        }
      });
      channel.stderr.on("data", () => undefined);
      channel.on("close", () => {
        if (timer) clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve(output);
      });
    });
  });
}

export async function detectMultiplexer(client: SSHClient): Promise<ShellMultiplexer> {
  const output = await execCapture(client, "command -v tmux || command -v screen || true").catch(() => "");
  const first = output.trim().split("\n")[0] ?? "";
  if (first.endsWith("/tmux")) return "tmux";
  if (first.endsWith("/screen")) return "screen";
  return null;
}

export function multiplexerCommand(multiplexer: Exclude<ShellMultiplexer, null>, name: string): string {
  // tmux 3.3+ forwards the wrapped folder reports only with allow-passthrough (-q: older tmux ignores it).
  return multiplexer === "tmux"
    ? `tmux new-session -A -s ${shellQuote(name)} \\; set-option -q -p allow-passthrough on`
    : `screen -D -R -S ${shellQuote(name)}`;
}

export function multiplexerKillCommand(multiplexer: Exclude<ShellMultiplexer, null>, name: string): string {
  return multiplexer === "tmux" ? `tmux kill-session -t ${shellQuote(name)}` : `screen -S ${shellQuote(name)} -X quit`;
}
