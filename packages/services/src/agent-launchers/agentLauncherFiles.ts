// File and process helpers of the agent launcher service (specs/agent-launchers.md): where each
// agent keeps its configuration, whether Orvlet's entry is there, and the one-shot Check runner
// (own process group under the parent-death watchdog, bounded output, timeout).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  AGENT_LAUNCHER_PROVIDER_ID,
  type AgentLauncherSetupFormat,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { shouldSpawnInDetachedProcessGroup, terminateProcessTree } from "#src/process/processTreeTerminator.js";
import { CODEX_BLOCK_BEGIN } from "./agentLauncherConfigWriters.js";

const CHECK_OUTPUT_CAP = 64 * 1024;

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Could not read ${path}: ${errorMessage(error)}`);
  }
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

function envDir(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value && isAbsolute(value) ? value : undefined;
}

/** The file Set up writes for a format (specs/agent-launchers.md, "Catalog"). */
export function agentLauncherSetupPath(format: AgentLauncherSetupFormat, env: NodeJS.ProcessEnv): string {
  const home = homeOf(env);
  switch (format) {
    case "codex-toml":
      return join(envDir(env, "CODEX_HOME") ?? join(home, ".codex"), "config.toml");
    case "opencode-json":
      return join(envDir(env, "XDG_CONFIG_HOME") ?? join(home, ".config"), "opencode", "opencode.json");
    case "pi-json":
      return join(envDir(env, "PI_CODING_AGENT_DIR") ?? join(home, ".pi", "agent"), "models.json");
    case "hermes-yaml":
      return join(envDir(env, "HERMES_HOME") ?? join(home, ".hermes"), "config.yaml");
    case "goose-json": {
      // Goose reads custom providers from its config dir: $GOOSE_PATH_ROOT/config when that is an
      // absolute path, otherwise the XDG config home (~/.config/goose, per Goose's own docs).
      const pathRoot = envDir(env, "GOOSE_PATH_ROOT");
      const configDir = pathRoot ? join(pathRoot, "config") : join(envDir(env, "XDG_CONFIG_HOME") ?? join(home, ".config"), "goose");
      return join(configDir, "custom_providers", `${AGENT_LAUNCHER_PROVIDER_ID}.json`);
    }
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether the target's own file has Orvlet's entry for this endpoint (and model, where it matters). */
export function hasMatchingSetup(
  format: AgentLauncherSetupFormat,
  text: string | null,
  endpoint: NormalizedAgentLauncherEndpoint,
  model: string,
): boolean {
  if (!text) return false;
  try {
    switch (format) {
      case "codex-toml":
        return text.includes(CODEX_BLOCK_BEGIN);
      case "opencode-json": {
        const provider = (JSON.parse(text) as { provider?: Record<string, unknown> }).provider?.[AGENT_LAUNCHER_PROVIDER_ID];
        return isObject(provider);
      }
      case "pi-json": {
        const provider = (JSON.parse(text) as { providers?: Record<string, unknown> }).providers?.[AGENT_LAUNCHER_PROVIDER_ID];
        if (!isObject(provider) || !Array.isArray(provider.models)) return false;
        const expectedBase = endpoint.protocol === "anthropic-messages" ? endpoint.base.replace(/\/v1$/, "") : endpoint.base;
        return provider.baseUrl === expectedBase && provider.models.some((entry) => isObject(entry) && entry.id === model);
      }
      case "hermes-yaml": {
        const parsed = parseYaml(text) as { providers?: Record<string, unknown> } | null;
        const provider = parsed?.providers?.[AGENT_LAUNCHER_PROVIDER_ID];
        return isObject(provider) && provider.base_url === endpoint.base;
      }
      case "goose-json": {
        const provider = JSON.parse(text) as { name?: unknown; base_url?: unknown; models?: unknown };
        return (
          provider.name === AGENT_LAUNCHER_PROVIDER_ID &&
          provider.base_url === `${endpoint.base}/chat/completions` &&
          Array.isArray(provider.models) &&
          provider.models.some((entry) => isObject(entry) && entry.name === model)
        );
      }
    }
  } catch {
    return false;
  }
}

export function validateSetupText(format: AgentLauncherSetupFormat, text: string): void {
  // The writers already refuse invalid input; this is a last guard before a file is replaced.
  if (format === "codex-toml") parseToml(text);
  else if (format === "hermes-yaml") parseYaml(text);
  else JSON.parse(text);
}

export function runOnce(
  file: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number | null; timedOut: boolean; output: string }> {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    const detached = shouldSpawnInDetachedProcessGroup();
    const launch = detached ? wrapWithParentDeathWatchdog(file, args, { platform: process.platform }) : { file, args, wrapped: false };
    const child = spawn(launch.file, [...launch.args], {
      cwd,
      env,
      stdio: (launch.wrapped ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
      detached,
      windowsHide: true,
    });
    if (launch.wrapped) attachParentDeathWatchdog(child);
    const append = (text: string) => {
      if (output.length < CHECK_OUTPUT_CAP) output = (output + text).slice(0, CHECK_OUTPUT_CAP);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, timeoutMs);
    timer.unref?.();
    const finish = (result: { exitCode: number | null; timedOut: boolean; output: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.once("error", (error) => finish({ exitCode: null, timedOut: false, output: `Could not start: ${error.message}` }));
    child.once("close", (code) => finish({ exitCode: timedOut ? null : code, timedOut, output }));
  });
}
