/**
 * Mosh detection for Remote Files terminals (specs/remote-files.md): reports whether the local
 * `mosh-client` and the server's `mosh-server` are ready for a user-selected terminal.
 */
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { MoshAvailability } from "@orvlet/shared";

/** The server probe's bounds (specs/remote-files.md). */
export const MOSH_PROBE_TIMEOUT_MS = 10_000;
export const MOSH_PROBE_MAX_BYTES = 4 * 1024;

/** Folders searched besides the Host's PATH (a GUI app's PATH often lacks Homebrew). */
export const MOSH_EXTRA_SEARCH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

/**
 * The server probe: `command -v` first, then the same Homebrew and /usr/local folders, because a
 * non-interactive SSH command's PATH usually omits them (a Homebrew mosh-server is otherwise missed).
 */
export const MOSH_SERVER_PROBE_COMMAND = `command -v mosh-server || for p in ${MOSH_EXTRA_SEARCH_DIRS.map((dir) => `'${dir}/mosh-server'`).join(" ")}; do if [ -x "$p" ]; then echo "$p"; break; fi; done; true`;

/** Finds an executable `mosh-client` in `searchPath` (PATH syntax) and the extra folders. */
export async function findLocalMosh(searchPath: string | undefined, extraDirs: readonly string[] = MOSH_EXTRA_SEARCH_DIRS): Promise<string | null> {
  const dirs = [...(searchPath ?? "").split(delimiter), ...extraDirs].filter((dir) => dir.trim().length > 0);
  for (const dir of new Set(dirs)) {
    const candidate = join(dir, "mosh-client");
    try {
      await access(candidate, fsConstants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

/** Runs the server probe through `run`; null means the probe itself failed. */
export async function probeServerMosh(
  run: (command: string) => Promise<string>,
  timeoutMs = MOSH_PROBE_TIMEOUT_MS,
): Promise<{ found: boolean; path?: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The Mosh probe timed out.")), timeoutMs);
    });
    const output = (await Promise.race([run(MOSH_SERVER_PROBE_COMMAND), timeout])).slice(0, MOSH_PROBE_MAX_BYTES);
    const path = output
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.endsWith("/mosh-server"));
    return path ? { found: true, path } : { found: false };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SSH_NOTE = "The terminal uses SSH until you select Mosh; Mosh needs a direct UDP route to the server.";

export function explainMosh(local: string | null, server: { found: boolean; path?: string } | null): string {
  const missing: string[] = [];
  if (!local) missing.push("Mosh's mosh-client is not installed on this Mac");
  if (server === null) missing.push("the server could not be checked for mosh-server");
  else if (!server.found) missing.push("the server does not have mosh-server installed");
  if (missing.length === 0) return `Mosh is ready: mosh-client and mosh-server were found. ${SSH_NOTE}`;
  const sentence = missing.join("; ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}. ${SSH_NOTE}`;
}

export async function detectMosh(options: {
  searchPath: string | undefined;
  extraDirs?: readonly string[];
  runOnServer: (command: string) => Promise<string>;
  timeoutMs?: number;
}): Promise<MoshAvailability> {
  const [local, server] = await Promise.all([
    findLocalMosh(options.searchPath, options.extraDirs),
    probeServerMosh(options.runOnServer, options.timeoutMs),
  ]);
  return {
    localClient: local,
    serverFound: server === null ? null : server.found,
    ...(server?.path ? { serverPath: server.path } : {}),
    explanation: explainMosh(local, server),
  };
}
