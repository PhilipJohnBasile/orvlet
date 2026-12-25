// Lazy node-pty loader for interactive terminals (specs/interactive-terminals.md "Terminal library").

import { constants } from "node:fs";
import { access, chmod, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The subset of node-pty the runtime uses; declared here so no type package is needed. */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
      encoding?: string | null;
    },
  ): PtyProcess;
}

/** Directory of a node-pty package the host already loaded (set by the Local Host). */
export const NODE_PTY_PATH_ENV = "ORVLET_NODE_PTY_PATH";

let cached: Promise<PtyModule> | undefined;

export function loadNodePty(env: NodeJS.ProcessEnv = process.env): Promise<PtyModule> {
  cached ??= importNodePty(env).catch((error: unknown) => {
    cached = undefined;
    throw error;
  });
  return cached;
}

async function importNodePty(env: NodeJS.ProcessEnv): Promise<PtyModule> {
  const failures: string[] = [];
  const hostPath = env[NODE_PTY_PATH_ENV]?.trim();
  if (hostPath) {
    try {
      const entry = join(hostPath, "lib", "index.js");
      return await preparePtyModule(await import(pathToFileURL(entry).href), entry);
    } catch (error) {
      failures.push(`${NODE_PTY_PATH_ENV}: ${errorMessage(error)}`);
    }
  }
  try {
    const loaded = await import("node-pty");
    return await preparePtyModule(loaded, createRequire(import.meta.url).resolve("node-pty"));
  } catch (error) {
    failures.push(errorMessage(error));
  }
  throw new Error(`node-pty could not be loaded (${failures.join("; ")})`);
}

async function preparePtyModule(loaded: unknown, entry: string): Promise<PtyModule> {
  const module = toPtyModule(loaded);
  if (process.platform !== "darwin") return module;

  // Resolve the same binding as unixTerminal.js, including a host-provided package.
  const require = createRequire(entry);
  const { dir } = require("./utils").loadNativeModule("pty") as { dir: string };
  const helper = resolve(dirname(entry), dir, "spawn-helper").replace(/\b(app|node_modules)\.asar(?=\/)/gu, "$1.asar.unpacked");
  try {
    await access(helper, constants.X_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    const info = await stat(helper);
    await chmod(helper, (info.mode & 0o777) | 0o100);
    await access(helper, constants.X_OK);
  }
  return module;
}

function toPtyModule(loaded: unknown): PtyModule {
  const candidate = loaded as { spawn?: unknown; default?: { spawn?: unknown } };
  const module = typeof candidate.spawn === "function" ? candidate : candidate.default;
  if (!module || typeof module.spawn !== "function") {
    throw new Error("node-pty has no spawn function");
  }
  return module as PtyModule;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]?.slice(0, 300) ?? message;
}
