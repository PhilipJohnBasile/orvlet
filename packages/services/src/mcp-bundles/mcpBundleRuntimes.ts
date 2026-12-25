// Observes which runtimes an MCP Bundle could use on this Host (specs/mcp-bundles.md). Each
// candidate is located on PATH without a shell and run once with `--version`. Nothing is installed.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { McpBundleRuntimeKind, McpBundleRuntimeProbe } from "@orvlet/shared";

const PROBE_TIMEOUT_MS = 5_000;

export interface McpBundleBuiltInNode {
  command: string;
  version: string;
  env: Record<string, string>;
}

/** Orvlet's own Node runtime: Electron run as Node, or the Node running this Host. */
export function resolveBuiltInNodeRuntime(): McpBundleBuiltInNode | undefined {
  if (!process.execPath) return undefined;
  if (process.versions.electron) {
    return { command: process.execPath, version: process.versions.node, env: { ELECTRON_RUN_AS_NODE: "1" } };
  }
  return { command: process.execPath, version: process.versions.node, env: {} };
}

async function findOnPath(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const directories = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const directory of directories) {
    const candidate = join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

function runVersion(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      ["--version"],
      { timeout: PROBE_TIMEOUT_MS, env, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolvePromise(undefined);
          return;
        }
        const match = /(\d+\.\d+(?:\.\d+)?)/u.exec(`${stdout}\n${stderr}`);
        resolvePromise(match?.[1]);
      },
    );
  });
}

async function probePath(
  kind: McpBundleRuntimeKind,
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<McpBundleRuntimeProbe[]> {
  const probes: McpBundleRuntimeProbe[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const path = await findOnPath(name, env);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const version = await runVersion(path, env);
    probes.push({ kind, source: "path", command: path, ...(version ? { version } : {}), available: version !== undefined });
  }
  return probes;
}

/** Candidates for one runtime kind, in preference order. */
export async function probeMcpBundleRuntimes(
  kind: McpBundleRuntimeKind | "none",
  options: { env?: NodeJS.ProcessEnv; builtInNode?: McpBundleBuiltInNode | null } = {},
): Promise<McpBundleRuntimeProbe[]> {
  const env = options.env ?? process.env;
  switch (kind) {
    case "node": {
      const builtIn = options.builtInNode === undefined ? resolveBuiltInNodeRuntime() : options.builtInNode;
      const fromPath = await probePath("node", ["node"], env);
      return [
        ...(builtIn
          ? [{ kind: "node" as const, source: "built-in" as const, command: builtIn.command, version: builtIn.version, available: true }]
          : []),
        ...fromPath,
      ];
    }
    case "python":
      return probePath("python", ["python3", "python"], env);
    case "uv":
      return probePath("uv", ["uv"], env);
    default:
      return [];
  }
}
