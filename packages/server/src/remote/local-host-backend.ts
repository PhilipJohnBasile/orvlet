import { spawn } from "node:child_process";
import { copyFile, readFile, stat } from "node:fs/promises";
import type { IRemoteBackend, StdioStream } from "@orvlet/server/remote/backend.js";
import { createCloseEventController } from "@orvlet/server/remote/closeEvent.js";

/** Local host adapter used only to run the official Dev Container CLI on this Mac. */
export class LocalHostBackend implements IRemoteBackend {
  private readonly children = new Set<ReturnType<typeof spawn>>();
  private disposed = false;

  async detect() {
    return { platform: process.platform, arch: process.arch };
  }

  async upload(localPath: string, remotePath: string): Promise<void> {
    await copyFile(localPath, remotePath);
  }

  async exec(command: string): Promise<StdioStream> {
    if (this.disposed) {
      throw new Error("The local Dev Container host is closed");
    }
    const child = spawn("/bin/sh", ["-c", command], {
      detached: true,
      stdio: "pipe",
      windowsHide: true,
    });
    this.children.add(child);

    return new Promise((resolve, reject) => {
      let settled = false;
      const finishError = (error: Error) => {
        if (settled) return;
        settled = true;
        this.children.delete(child);
        reject(error);
      };
      child.once("error", finishError);
      child.once("spawn", () => {
        if (!child.stdin || !child.stdout || !child.stderr) {
          finishError(new Error("Local Dev Container command streams are unavailable"));
          return;
        }
        const onClose = createCloseEventController();
        let closed = false;
        const fireClose = (code: number | null) => {
          if (closed) return;
          closed = true;
          this.children.delete(child);
          onClose.fire(code ?? 1);
        };
        child.once("close", (code) => fireClose(code));
        resolve({
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          onClose: onClose.event,
        });
      });
    });
  }

  async exists(remotePath: string): Promise<boolean> {
    try {
      return (await stat(remotePath)).isFile();
    } catch {
      return false;
    }
  }

  readFile(remotePath: string): Promise<string> {
    return readFile(remotePath, "utf8");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const child of this.children) {
      this.signalProcessGroup(child, "SIGTERM");
    }
    const pending = [...this.children];
    if (pending.length > 0) {
      const timer = setTimeout(() => {
        for (const child of pending) {
          this.signalProcessGroup(child, "SIGKILL");
        }
      }, 1_000);
      timer.unref();
    }
  }

  async disposeAndWait(options?: { graceTimeoutMs?: number; killWaitTimeoutMs?: number }): Promise<void> {
    this.dispose();
    const graceTimeoutMs = options?.graceTimeoutMs ?? 1_000;
    const killWaitTimeoutMs = options?.killWaitTimeoutMs ?? 1_000;
    await Promise.race([
      Promise.all([...this.children].map((child) => new Promise<void>((resolve) => child.once("close", () => resolve())))),
      new Promise<void>((resolve) => setTimeout(resolve, graceTimeoutMs)),
    ]);
    for (const child of this.children) {
      this.signalProcessGroup(child, "SIGKILL");
    }
    await Promise.race([
      Promise.all([...this.children].map((child) => new Promise<void>((resolve) => child.once("close", () => resolve())))),
      new Promise<void>((resolve) => setTimeout(resolve, killWaitTimeoutMs)),
    ]);
  }

  private signalProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
    if (child.exitCode !== null || child.signalCode !== null || child.pid == null) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // The process may have ended between its state check and the signal.
      }
    }
  }
}
