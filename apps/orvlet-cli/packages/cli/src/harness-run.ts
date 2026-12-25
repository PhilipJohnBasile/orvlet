// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet launch exec <pi|opencode> [args...]` and `orvlet exec pi|opencode [args...]` (ledger row 2272) run
// the harness with Orvlet's settings and sessions folders and nothing else: no engine is started or
// probed, no local provider is registered, and the arguments reach the harness unchanged.
// `orvlet launch <pi|opencode>` (row 2282) reuses an engine that already answers and never stops it.
// specs/harness-install.md.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  FLINT_TOOL_GUIDANCE_NOTE,
  buildAgentLauncherCommand,
  getAgentLauncherTarget,
  harnessDirectories,
  harnessIsolationEnv,
  normalizeAgentLauncherEndpoint,
  piIsolatedModelsJson,
  type HarnessDirectories,
  type IsolatedHarnessId,
} from "@orvlet/shared/agent-launchers";
import { ensureOpenCode, ensurePi, HarnessInstallRefusal, type HarnessInstallDeps } from "./harness-install.js";

export const HARNESS_IDS: readonly IsolatedHarnessId[] = ["pi", "opencode"];
const FLINT_MAX_TOKENS = 8192;

export function isHarnessId(value: string | undefined): value is IsolatedHarnessId {
  return value === "pi" || value === "opencode";
}

export interface HarnessRunDeps extends HarnessInstallDeps {
  env: NodeJS.ProcessEnv;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  /** Runs the harness and resolves with its exit code. */
  launch?: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
  /** Resolves the harness executable; defaults to the pinned, verified install. */
  resolveBinary?: (id: IsolatedHarnessId) => Promise<string>;
  /** True when an engine already answers at the address. */
  probeEngine?: (baseUrl: string) => Promise<boolean>;
}

export function agentLauncherBase(env: NodeJS.ProcessEnv): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet", "agent-launchers");
}

async function makeDirs(dirs: HarnessDirectories): Promise<void> {
  for (const dir of [dirs.config, dirs.data, dirs.state, dirs.cache]) await mkdir(dir, { recursive: true, mode: 0o700 });
}

async function defaultLaunch(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return await new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function defaultProbe(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(2000) });
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}

function resolver(id: IsolatedHarnessId, deps: HarnessRunDeps): Promise<string> {
  if (deps.resolveBinary) return deps.resolveBinary(id);
  const base = agentLauncherBase(deps.env);
  return id === "pi" ? ensurePi(base, deps) : ensureOpenCode(base, deps);
}

function passThroughEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "COLORTERM", "NO_COLOR", "SSL_CERT_FILE", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ORVLET_DATA_BASE_DIR"];
  return Object.fromEntries(keep.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
}

/** Row 2272: harness with Orvlet's folders, no engine, no provider, arguments unchanged. */
export async function runHarnessExec(id: IsolatedHarnessId, args: readonly string[], deps: HarnessRunDeps): Promise<number> {
  try {
    const dirs = harnessDirectories(agentLauncherBase(deps.env), id);
    await makeDirs(dirs);
    const file = await resolver(id, deps);
    const env = { ...passThroughEnv(deps.env), ...harnessIsolationEnv(id, dirs) };
    return await (deps.launch ?? defaultLaunch)(file, [...args], env);
  } catch (error) {
    deps.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof HarnessInstallRefusal ? 3 : 1;
  }
}

/** Row 2282: reuse a running engine and leave it running when the harness quits. */
export async function runHarnessSession(
  id: IsolatedHarnessId,
  options: { url: string; model: string; key?: string; args?: readonly string[] },
  deps: HarnessRunDeps,
): Promise<number> {
  try {
    const endpoint = normalizeAgentLauncherEndpoint({ baseUrl: options.url, protocol: "openai-chat" }, (value) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/u.test(value));
    if (!(await (deps.probeEngine ?? defaultProbe)(endpoint.base))) {
      deps.stderr.write(`No engine answers at ${endpoint.base}. Start the Orvlet Engine first; it keeps running after the harness quits.\n`);
      return 1;
    }
    deps.stdout.write(`Using the engine already running at ${endpoint.base}; it keeps running when ${id} quits.\n`);
    const dirs = harnessDirectories(agentLauncherBase(deps.env), id);
    await makeDirs(dirs);
    let guidancePath: string | undefined;
    const extraEnv: Record<string, string> = {};
    if (id === "pi") {
      await writeFile(join(dirs.config, "models.json"), piIsolatedModelsJson(endpoint, options.model, FLINT_MAX_TOKENS, options.key ? "ORVLET_PI_API_KEY" : undefined), { mode: 0o600 });
      if (options.key) extraEnv.ORVLET_PI_API_KEY = options.key;
    } else {
      guidancePath = join(dirs.config, "orvlet-tool-guidance.md");
      await writeFile(guidancePath, `${FLINT_TOOL_GUIDANCE_NOTE}\n`, { mode: 0o600 });
    }
    const command = buildAgentLauncherCommand({
      target: getAgentLauncherTarget(id)!,
      endpoint,
      model: options.model,
      mode: "launch",
      ...(options.key && id === "opencode" ? { apiKey: options.key } : {}),
      harnessDirs: dirs,
      maxTokens: FLINT_MAX_TOKENS,
      ...(guidancePath ? { guidancePath } : {}),
    });
    const file = await resolver(id, deps);
    const code = await (deps.launch ?? defaultLaunch)(file, [...command.args, ...(options.args ?? [])], { ...passThroughEnv(deps.env), ...command.env, ...extraEnv });
    // The engine is deliberately not stopped: only the user stops it.
    return code;
  } catch (error) {
    deps.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof HarnessInstallRefusal ? 3 : 1;
  }
}
