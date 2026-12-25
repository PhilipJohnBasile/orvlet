// How an ACP session process is started: `orvlet acp` on this Mac, or on a runner through the
// system `ssh` client (specs/headless-server.md, "Runners"). A runner receives no local credential:
// the ssh process gets a minimal environment, agent/port/X11 forwarding is off, the host key must
// already be known, and the only variables sent are an environment profile's `env`.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { gatedSshAuthSock } from "@orvlet/shared";
import { resolveSelfInvocation } from "../self-invocation.js";
import type { AcpCommand } from "./acp-process.js";
import type { EnvironmentProfile, RunnerConfig } from "./config-files.js";

/** Variables of this process that an ACP child must never inherit. */
const PRIVATE_PREFIXES = ["ORVLET_SERVE_"];

export function localAcpCommand(
  baseEnv: NodeJS.ProcessEnv,
  profile: EnvironmentProfile | undefined,
  cwd: string,
  options: { disableAutomationTools?: boolean; disableMemoryTools?: boolean } = {},
): AcpCommand {
  const self = resolveSelfInvocation();
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !PRIVATE_PREFIXES.some((prefix) => key.startsWith(prefix))) env[key] = value;
  }
  // Touch ID for SSH keys (specs/touch-id-ssh-auth.md): sessions sign through Orvlet's gate while it is on.
  const gate = gatedSshAuthSock(baseEnv);
  return {
    file: self.file,
    args: [...self.prefixArgs, "acp"],
    env: {
      ...env,
      ...self.env,
      ...profile?.env,
      ...(options.disableAutomationTools ? { ORVLET_DISABLE_AUTOMATION_TOOLS: "1" } : {}),
      ...(options.disableMemoryTools ? { ORVLET_DISABLE_MEMORY_TOOLS: "1" } : {}),
      ...(gate ? { SSH_AUTH_SOCK: gate } : {}),
    },
    cwd,
  };
}

export function shQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function expandLocalHome(path: string, env: NodeJS.ProcessEnv): string {
  return path.startsWith("~/") ? `${env.HOME?.trim() || homedir()}${path.slice(1)}` : path;
}

/** The environment of the local `ssh` process: only what ssh itself needs. */
export function sshProcessEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // No locale variables either, so a `SendEnv LANG LC_*` in the user's ssh configuration sends nothing.
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "SSH_AUTH_SOCK"]) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  // Touch ID for SSH keys (specs/touch-id-ssh-auth.md): the runner connection signs through the gate.
  const gate = gatedSshAuthSock(baseEnv);
  if (gate) env.SSH_AUTH_SOCK = gate;
  return env;
}

export function sshArgs(runner: RunnerConfig, env: NodeJS.ProcessEnv, remoteCommand: string): string[] {
  if (/[\r\n]/u.test(runner.orvletCommand)) throw new Error("orvletCommand must be one line.");
  return [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ForwardAgent=no",
    "-o", "ClearAllForwardings=yes",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "ConnectTimeout=20",
    "-p", String(runner.port),
    ...(runner.identityFile ? ["-i", expandLocalHome(runner.identityFile, env), "-o", "IdentitiesOnly=yes"] : []),
    ...(runner.knownHostsFile ? ["-o", `UserKnownHostsFile=${expandLocalHome(runner.knownHostsFile, env)}`] : []),
    `${runner.user}@${runner.host}`,
    "--",
    remoteCommand,
  ];
}

function remoteEnvPrefix(profile: EnvironmentProfile | undefined): string {
  const entries = Object.entries(profile?.env ?? {});
  return entries.length > 0 ? `env ${entries.map(([key, value]) => `${key}=${shQuote(value)}`).join(" ")} ` : "";
}

export function runnerAcpCommand(runner: RunnerConfig, baseEnv: NodeJS.ProcessEnv, profile: EnvironmentProfile | undefined): AcpCommand {
  return {
    file: "ssh",
    args: sshArgs(runner, baseEnv, `${remoteEnvPrefix(profile)}${runner.orvletCommand} acp`),
    env: sshProcessEnv(baseEnv),
  };
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; input?: Buffer; timeoutMs: number; maxBuffer?: number }): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { env: options.env, ...(options.cwd ? { cwd: options.cwd } : {}), timeout: options.timeoutMs, maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024, encoding: "buffer" },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") || (error && code !== 0 && !stderr.length ? error.message : "") });
      },
    );
    if (options.input) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/** Runs a shell command line on the runner. */
export function runOnRunner(
  runner: RunnerConfig,
  baseEnv: NodeJS.ProcessEnv,
  remoteCommand: string,
  options: { input?: Buffer; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<CommandResult> {
  return run("ssh", sshArgs(runner, baseEnv, remoteCommand), {
    env: sshProcessEnv(baseEnv),
    timeoutMs: options.timeoutMs ?? 120_000,
    ...(options.input ? { input: options.input } : {}),
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
  });
}

const SETUP_TIMEOUT_MS = 10 * 60_000;

/** Runs an environment's setup script in `cwd` (locally or on the runner). */
export function runSetupScript(
  script: string,
  cwd: string,
  baseEnv: NodeJS.ProcessEnv,
  profile: EnvironmentProfile,
  runner: RunnerConfig | undefined,
): Promise<CommandResult> {
  if (runner) {
    return runOnRunner(runner, baseEnv, `cd ${shQuote(cwd)} && ${remoteEnvPrefix(profile)}/bin/sh -c ${shQuote(script)}`, {
      timeoutMs: SETUP_TIMEOUT_MS,
    });
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !PRIVATE_PREFIXES.some((prefix) => key.startsWith(prefix))) env[key] = value;
  }
  return run("/bin/sh", ["-c", script], { env: { ...env, ...profile.env }, cwd, timeoutMs: SETUP_TIMEOUT_MS });
}
