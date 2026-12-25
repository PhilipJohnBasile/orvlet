// A runner on this Mac for the Move to runner tests (specs/cloud-runner-sessions.md, "Desktop: Move to
// runner"): commands run in /bin/sh with a scratch HOME as the runner's home, and an upload is a file
// copy. The real SSH path is tests/runner-move-task.row817.test.ts.
import { spawn } from "node:child_process";
import { copyFile, writeFile } from "node:fs/promises";
import type { IRemoteBackend, StdioStream } from "../../packages/server/src/remote/backend.ts";

export interface RunnerShellBackendOptions {
  /** The upload writes a partial file and fails, as a broken SFTP write does. */
  failUpload?: boolean;
  /** The upload writes bytes that are not a tar archive, so unpacking fails on the runner. */
  corruptUpload?: boolean;
  /** Folders put before PATH on the runner (for example a recording `tar` wrapper). */
  pathPrefix?: string[];
}

export function runnerShellBackend(home: string, options: RunnerShellBackendOptions = {}) {
  const commands: string[] = [];
  const uploads: string[] = [];
  const path = [...(options.pathPrefix ?? []), process.env.PATH ?? "/usr/bin:/bin"].join(":");
  const backend: Pick<IRemoteBackend, "exec" | "upload"> = {
    async upload(localPath, remotePath) {
      uploads.push(remotePath);
      if (options.failUpload) {
        await writeFile(remotePath, "partial");
        throw new Error("SFTP write failed");
      }
      if (options.corruptUpload) {
        await writeFile(remotePath, "this is not a tar archive\n".repeat(64));
        return;
      }
      await copyFile(localPath, remotePath);
    },
    async exec(command): Promise<StdioStream> {
      commands.push(command);
      const child = spawn("/bin/sh", ["-c", command], {
        env: { PATH: path, HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        onClose: (listener) => {
          const handler = (code: number | null) => listener(code ?? 1);
          child.once("close", handler);
          return { dispose: () => child.off("close", handler) };
        },
      };
    },
  };
  return { backend, commands, uploads };
}
