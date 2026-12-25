// What a sidecar gets (specs/sidecars.md, "Environment" and "The `orvlet` command"): a short list
// of variables, the bridge file path, and an `orvlet` script that runs this installation's CLI.
// No credential, token or other Orvlet variable is passed.
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MCP_BRIDGE_FILE_ENV } from "@orvlet/shared/mcp-bridge";
import { buildMcpServeCommand, type ResolvedAgentCommand } from "../mcpBridge/mcpBridgeSnippet.js";

const PASSED_THROUGH = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"] as const;
const FALLBACK_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

export function buildSidecarBaseEnv(input: {
  parentEnv: NodeJS.ProcessEnv;
  binDir: string;
  bridgeFilePath: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSED_THROUGH) {
    const value = input.parentEnv[name];
    if (typeof value === "string" && value) env[name] = value;
  }
  env.PATH = `${input.binDir}:${input.parentEnv.PATH?.trim() || FALLBACK_PATH}`;
  env[MCP_BRIDGE_FILE_ENV] = input.bridgeFilePath;
  return env;
}

/** POSIX single-quoting for the wrapper script. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const SIDECAR_ORVLET_REFUSAL = "Sidecars can use orvlet rpc and orvlet send only.";

/**
 * The `orvlet` script: the agent CLI for `rpc` and `send` only, the commands whose effects the user
 * confirms in Orvlet (specs/sidecars.md). Anything else exits with code 2.
 */
export function buildSidecarOrvletScript(resolved: ResolvedAgentCommand): string {
  const base = buildMcpServeCommand(resolved);
  // buildMcpServeCommand appends `mcp serve`; the wrapper passes the caller's arguments instead.
  const args = base.args.slice(0, -2);
  const envPrefix = Object.entries(base.env).map(([name, value]) => `${name}=${shellQuote(value)}`);
  // `env -u NODE_OPTIONS`: a sidecar's NODE_OPTIONS cannot inject code into the CLI (not a boundary).
  const command = ["env", "-u", "NODE_OPTIONS", ...envPrefix, shellQuote(base.command), ...args.map(shellQuote)];
  return [
    "#!/bin/sh",
    "# Written by Orvlet for sidecars (specs/sidecars.md): runs this installation's orvlet rpc and orvlet send only.",
    'case "$1" in',
    `  rpc|send) exec ${command.join(" ")} "$@" ;;`,
    `  *) echo ${shellQuote(SIDECAR_ORVLET_REFUSAL)} >&2; exit 2 ;;`,
    "esac",
    "",
  ].join("\n");
}

/** Writes `{binDir}/orvlet` (mode 0700) atomically. */
export async function writeSidecarOrvletScript(binDir: string, resolved: ResolvedAgentCommand): Promise<string> {
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await chmod(binDir, 0o700);
  const target = join(binDir, "orvlet");
  const temporary = join(binDir, `.orvlet.${process.pid}.tmp`);
  await writeFile(temporary, buildSidecarOrvletScript(resolved), { mode: 0o700 });
  await rename(temporary, target);
  return target;
}
