// Clipboard text for the TUI's right-click paste (specs/tui.md, "Transcript search, copy on select
// and paste"): the system clipboard tools, with argument arrays (no shell), a deadline and a size
// limit. Reading happens only when the user right-clicks.
import { spawn } from "node:child_process";
import type { TuiReadClipboardText } from "@orvlet/tui";

export const CLIPBOARD_TEXT_READ_MAX_BYTES = 1024 * 1024;
export const CLIPBOARD_TEXT_READ_TIMEOUT_MS = 2_000;

export type ClipboardTextReadResult = { exitCode: number | null; stdout: Buffer; tooLarge?: boolean };

export type ClipboardTextReadRunner = (
  file: string,
  args: string[],
  options: { maxBytes: number; timeoutMs: number },
) => Promise<ClipboardTextReadResult>;

export function clipboardTextReadCommands(platform: NodeJS.Platform): Array<{ file: string; args: string[] }> {
  if (platform === "darwin") return [{ file: "pbpaste", args: [] }];
  if (platform === "linux") {
    return [
      { file: "wl-paste", args: ["--no-newline"] },
      { file: "xclip", args: ["-selection", "clipboard", "-o"] },
      { file: "xsel", args: ["--clipboard", "--output"] },
    ];
  }
  return [];
}

export function createNodeClipboardTextReader(
  options: { platform?: NodeJS.Platform; runCommand?: ClipboardTextReadRunner; maxBytes?: number } = {},
): TuiReadClipboardText {
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? runCommandOutput;
  const maxBytes = options.maxBytes ?? CLIPBOARD_TEXT_READ_MAX_BYTES;
  return async () => {
    const commands = clipboardTextReadCommands(platform);
    if (commands.length === 0) throw new Error("Reading the clipboard is not supported on this platform.");
    for (const command of commands) {
      const result = await runCommand(command.file, command.args, { maxBytes, timeoutMs: CLIPBOARD_TEXT_READ_TIMEOUT_MS });
      if (result.tooLarge) throw new Error(`Clipboard text exceeds ${maxBytes} bytes.`);
      if (result.exitCode !== 0) continue;
      const text = result.stdout.toString("utf8");
      return text.length > 0 ? text : null;
    }
    throw new Error("No clipboard tool could be read (pbpaste, wl-paste, xclip or xsel).");
  };
}

async function runCommandOutput(
  file: string,
  args: string[],
  options: { maxBytes: number; timeoutMs: number },
): Promise<ClipboardTextReadResult> {
  return await new Promise<ClipboardTextReadResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve({ exitCode: -1, stdout: Buffer.alloc(0) });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (result: ClipboardTextReadResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ exitCode: -1, stdout: Buffer.alloc(0) });
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > options.maxBytes) {
        child.kill();
        finish({ exitCode: -1, stdout: Buffer.alloc(0), tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish({ exitCode: -1, stdout: Buffer.alloc(0) }));
    child.on("close", (exitCode) => finish({ exitCode, stdout: Buffer.concat(chunks) }));
  });
}
