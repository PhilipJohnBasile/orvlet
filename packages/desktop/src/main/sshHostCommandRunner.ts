import { spawn } from "node:child_process";
import { homedir } from "node:os";
import {
  SSH_HOST_COMMAND_MAX_OUTPUT_BYTES,
  SSH_HOST_COMMAND_TIMEOUT_MS,
  parseSshHostCommandOutput,
  validateSshHostCommand,
  type SshHostCommandResolution,
} from "@orvlet/shared";

export interface SshHostCommandRunnerOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs the SSH form's Host command typed by the user (specs/ssh-remote-workspaces.md, "Host chosen by
 * a command"): no terminal, standard input closed, bounded time and output. The output is parsed as a
 * host name and never executed.
 */
export function resolveSshHostCommand(
  request: { command: unknown; username?: unknown },
  options: SshHostCommandRunnerOptions = {},
): Promise<SshHostCommandResolution> {
  const checked = validateSshHostCommand(request.command);
  if (!checked.ok) return Promise.resolve(checked);
  const fallbackUser = typeof request.username === "string" ? request.username : "";
  const timeoutMs = options.timeoutMs ?? SSH_HOST_COMMAND_TIMEOUT_MS;
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let timedOut = false;
    const child = spawn("/bin/sh", ["-c", checked.command], {
      cwd: options.cwd ?? homedir(),
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (value: SshHostCommandResolution) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > SSH_HOST_COMMAND_MAX_OUTPUT_BYTES) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 2_000) stderr += chunk;
    });
    child.on("error", (error) => finish({ ok: false, error: `The host command could not start: ${error.message}` }));
    child.on("close", (code) => {
      if (timedOut) return finish({ ok: false, error: `The host command did not finish within ${Math.round(timeoutMs / 1000)} seconds.` });
      if (overflow) return finish({ ok: false, error: "The host command printed too much output." });
      if (code !== 0) {
        const detail = stderr.trim().slice(0, 300);
        return finish({ ok: false, error: `The host command failed (exit ${code ?? "signal"})${detail ? `: ${detail}` : "."}` });
      }
      finish(parseSshHostCommandOutput(stdout, fallbackUser));
    });
  });
}
