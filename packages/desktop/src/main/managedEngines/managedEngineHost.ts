/**
 * Host facts for managed engine installs (specs/managed-engine-installs-row-1631.md): the free
 * space of the install volume and the active developer folder. Both are local reads; neither
 * opens the Command Line Tools installer.
 */
import { execFile } from "node:child_process";
import { mkdir, statfs } from "node:fs/promises";

/** Free bytes for an unprivileged user on the volume holding `path` (created when missing). */
export async function readFreeBytes(path: string): Promise<number | undefined> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await statfs(path);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return undefined;
  }
}

/**
 * `xcode-select -p`: the developer folder of Xcode or the Command Line Tools, or undefined when
 * neither is installed. `xcode-select -p` only prints; it never offers an install.
 */
export function readDeveloperDirectory(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("/usr/bin/xcode-select", ["-p"], { timeout: 5_000 }, (error, stdout) => {
      const path = String(stdout).trim();
      resolve(error || !path.startsWith("/") ? undefined : path);
    });
  });
}
