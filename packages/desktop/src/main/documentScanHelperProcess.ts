// Runs the bundled scan helper (specs/document-scan-pdf.md): stdout split into lines, bounded output,
// a hard time limit, and SIGTERM then SIGKILL when the job is cancelled. No shell. Electron-free.
import { spawn } from "node:child_process";
import type { DocumentScanHelperRun } from "./documentScan.js";

const MAX_HELPER_OUTPUT_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;

export function runDocumentScanHelper(
  helperPath: string,
  args: string[],
  options: { signal: AbortSignal; timeoutMs: number; onLine(line: string): void },
): Promise<DocumentScanHelperRun> {
  return new Promise((resolve) => {
    const child = spawn(helperPath, args, { stdio: ["ignore", "pipe", "ignore"] });
    let buffered = "";
    let received = 0;
    let lastLine: string | null = null;
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(stop, options.timeoutMs);
    if (options.signal.aborted) stop();
    options.signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      received += chunk.length;
      if (received > MAX_HELPER_OUTPUT_BYTES) {
        stop();
        return;
      }
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) {
          lastLine = line;
          options.onLine(line);
        }
        newline = buffered.indexOf("\n");
      }
    });
    const finish = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", stop);
      const tail = buffered.trim();
      if (tail && !stopped) lastLine = tail;
      resolve({ lastLine, stopped });
    };
    child.once("error", finish);
    child.once("close", finish);
  });
}

