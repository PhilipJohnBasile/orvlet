// Reads a program's help for a command form (specs/terminal-workbench.md, "Command forms from
// `--help`"): `<program> [subcommands] --help`, then `-h` when that printed nothing. No shell, the
// project folder as working folder, 5 seconds, 256 KiB, pagers and colors off. The process group
// ends on timeout and when the Host dies (parent-death watchdog).
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { TERMINAL_HELP_OUTPUT_MAX_BYTES, type ReadCommandHelpResult } from "@orvlet/shared/terminal-workbench-protocol";

const HELP_TIMEOUT_MS = 5_000;

interface HelpRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  error?: string;
}

function runOnce(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<HelpRun> {
  return new Promise((resolve) => {
    const launch = wrapWithParentDeathWatchdog(program, args, { platform: process.platform });
    const child = spawn(launch.file, [...launch.args], {
      cwd,
      env,
      stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
      detached: true,
    });
    attachParentDeathWatchdog(child);
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let bytes = 0;
    let truncated = false;
    let settled = false;
    const killGroup = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };
    const timer = setTimeout(() => {
      truncated = true;
      killGroup();
    }, HELP_TIMEOUT_MS);
    const collect = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (bytes >= TERMINAL_HELP_OUTPUT_MAX_BYTES) return;
      const room = TERMINAL_HELP_OUTPUT_MAX_BYTES - bytes;
      chunks[stream].push(chunk.subarray(0, room));
      bytes += Math.min(room, chunk.length);
      if (bytes >= TERMINAL_HELP_OUTPUT_MAX_BYTES) {
        truncated = true;
        killGroup();
      }
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    const finish = (result: Omit<HelpRun, "stdout" | "stderr" | "truncated">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(chunks.stdout).toString("utf8"),
        stderr: Buffer.concat(chunks.stderr).toString("utf8"),
        truncated,
        ...result,
      });
    };
    child.once("error", (error) => finish({ exitCode: null, error: error.message }));
    child.once("close", (code) => finish({ exitCode: code }));
  });
}

export async function readCommandHelp(params: {
  workspacePath: string;
  program: string;
  subcommands: readonly string[];
  env: NodeJS.ProcessEnv;
}): Promise<ReadCommandHelpResult> {
  const folder = await stat(params.workspacePath).catch(() => null);
  if (!folder?.isDirectory()) return { ok: false, message: "The project folder does not exist." };
  const env: NodeJS.ProcessEnv = {
    ...params.env,
    TERM: "dumb",
    NO_COLOR: "1",
    PAGER: "cat",
    MANPAGER: "cat",
    GIT_PAGER: "cat",
    COLUMNS: "100",
  };
  for (const flag of ["--help", "-h"]) {
    const args = [...params.subcommands, flag];
    const run = await runOnce(params.program, args, params.workspacePath, env);
    const text = run.stdout.trim() ? run.stdout : run.stderr;
    // The watchdog wrapper execs the program; 127 means the shell could not find it.
    if (/ENOENT|No such file/.test(run.error ?? "") || run.exitCode === 127) {
      return { ok: false, message: `${params.program} was not found on this Mac's PATH.` };
    }
    if (text.trim()) {
      return {
        ok: true,
        command: [params.program, ...args].join(" "),
        text,
        exitCode: run.exitCode,
        truncated: run.truncated,
      };
    }
  }
  return { ok: false, message: `${params.program} printed no help.` };
}
