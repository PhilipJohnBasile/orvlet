// Native macOS banners for the TUI's `macos` notification method (specs/tui.md, "Notifications").
// Apple Terminal understands neither OSC 9 nor OSC 777, so the CLI posts the banner itself through
// /usr/bin/osascript: an argument vector (no shell), stdio ignored, a 10 s deadline, never awaited by
// the screen. The text is the TUI's fixed notification text; nothing is sent over the network.
import { spawn } from "node:child_process";

export const MACOS_OSASCRIPT_PATH = "/usr/bin/osascript";
export const MACOS_NOTIFICATION_TIMEOUT_MS = 10_000;

export type MacosNotificationRunner = (
  file: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<{ exitCode: number | null }>;

export type TuiMacosNotificationPoster = (notification: { title: string; text: string }) => Promise<boolean>;

/** An AppleScript string literal: quotes and backslashes escaped, control characters removed. */
export function appleScriptString(value: string): string {
  const cleaned = [...value]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
    })
    .join("");
  return `"${cleaned.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

export function macosNotificationArgs(notification: { title: string; text: string }): string[] {
  return [
    "-e",
    `display notification ${appleScriptString(notification.text)} with title ${appleScriptString(notification.title)}`,
  ];
}

/** Undefined off macOS: the TUI then never resolves to `macos` and `macos` falls back to the bell. */
export function createMacosNotificationPoster(
  options: { platform?: NodeJS.Platform; runCommand?: MacosNotificationRunner } = {},
): TuiMacosNotificationPoster | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const runCommand = options.runCommand ?? runMacosNotificationCommand;
  return async (notification) => {
    try {
      const result = await runCommand(MACOS_OSASCRIPT_PATH, macosNotificationArgs(notification), {
        timeoutMs: MACOS_NOTIFICATION_TIMEOUT_MS,
      });
      return result.exitCode === 0;
    } catch {
      return false;
    }
  };
}

/** Runs the poster command: no shell, stdio ignored, SIGKILL at the deadline (exit code null). */
export async function runMacosNotificationCommand(
  file: string,
  args: string[],
  options: { timeoutMs: number },
): Promise<{ exitCode: number | null }> {
  return await new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: "ignore", windowsHide: true });
    } catch {
      resolve({ exitCode: -1 });
      return;
    }
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, options.timeoutMs);
    timer.unref();
    child.once("error", () => finish(-1));
    child.once("exit", (code) => finish(code));
  });
}
