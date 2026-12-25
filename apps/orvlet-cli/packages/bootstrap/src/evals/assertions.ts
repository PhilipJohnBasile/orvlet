// Evaluation assertions (specs/evaluations.md, "Case files"). Run by the evaluator in the case's
// worktree after the agent finished; paths never leave the worktree.
import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  EVALUATION_DEFAULT_COMMAND_TIMEOUT_SECONDS,
  type EvaluationAssertion,
  type EvaluationAssertionOutcome,
} from "@orvlet/shared/evaluations";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { readFileAtCommit } from "./git.js";

const OUTPUT_TAIL_CHARS = 4_000;
const KILL_GRACE_MS = 5_000;

export function describeAssertion(assertion: EvaluationAssertion): string {
  switch (assertion.type) {
    case "command":
      return `command exits 0: ${assertion.run}`;
    case "fileContains":
      return assertion.text !== undefined
        ? `${assertion.path} contains "${assertion.text}"`
        : `${assertion.path} matches /${assertion.pattern}/`;
    case "fileUnchanged":
      return `${assertion.path} is unchanged`;
  }
}

/** Resolves a case path inside the worktree, following symlinks; null when it would leave it. */
export async function resolveWorktreePath(worktree: string, path: string): Promise<string | null> {
  if (isAbsolute(path)) return null;
  const root = await realpath(worktree);
  const candidate = resolve(root, path);
  const inside = (target: string) => {
    const rel = relative(root, target);
    return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  };
  if (!inside(candidate)) return null;
  try {
    const real = await realpath(candidate);
    return inside(real) ? real : null;
  } catch (error) {
    // A missing file is inside as long as its lexical path is.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
    return null;
  }
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}

export async function runCommandAssertion(input: {
  worktree: string;
  command: string;
  timeoutSeconds: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{ passed: boolean; detail: string }> {
  const shell = "/bin/sh";
  const shellArgs = ["-c", input.command];
  const launch = wrapWithParentDeathWatchdog(shell, shellArgs, { platform: process.platform });
  const child = spawn(launch.file, [...launch.args], {
    cwd: input.worktree,
    env: input.env,
    stdio: (launch.wrapped
      ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"])
      : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  if (launch.wrapped) attachParentDeathWatchdog(child);
  let output = "";
  const append = (chunk: Buffer) => {
    output = tail(output + chunk.toString("utf8"));
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  let timedOut = false;
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // Already gone.
    }
  };
  const stop = () => {
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, input.timeoutSeconds * 1000);
  input.signal?.addEventListener("abort", stop, { once: true });
  // A run stopped before this assertion started must not run its command to the timeout.
  if (input.signal?.aborted) stop();
  const code = await new Promise<number | null>((resolveExit) => {
    child.once("error", (error) => {
      output = tail(`${output}${error.message}\n`);
      resolveExit(null);
    });
    child.once("close", (exitCode) => resolveExit(exitCode));
  });
  clearTimeout(timer);
  input.signal?.removeEventListener("abort", stop);
  if (timedOut) return { passed: false, detail: tail(`Timed out after ${input.timeoutSeconds} s.\n${output}`) };
  return {
    passed: code === 0,
    detail: code === 0 ? tail(output) : tail(`Exit code ${code ?? "none"}.\n${output}`),
  };
}

export async function runAssertion(input: {
  assertion: EvaluationAssertion;
  worktree: string;
  projectRoot: string;
  fixtureCommit: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<EvaluationAssertionOutcome> {
  const { assertion } = input;
  const description = describeAssertion(assertion);
  try {
    if (assertion.type === "command") {
      const result = await runCommandAssertion({
        worktree: input.worktree,
        command: assertion.run,
        timeoutSeconds: assertion.timeout ?? EVALUATION_DEFAULT_COMMAND_TIMEOUT_SECONDS,
        env: input.env,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return { description, passed: result.passed, ...(result.detail ? { detail: result.detail } : {}) };
    }
    const target = await resolveWorktreePath(input.worktree, assertion.path);
    if (!target) return { description, passed: false, detail: "The path leaves the worktree." };
    if (assertion.type === "fileContains") {
      let text: string;
      try {
        text = await readFile(target, "utf8");
      } catch {
        return { description, passed: false, detail: "The file does not exist." };
      }
      if (assertion.text !== undefined) {
        return text.includes(assertion.text)
          ? { description, passed: true }
          : { description, passed: false, detail: "The text was not found." };
      }
      let pattern: RegExp;
      try {
        pattern = new RegExp(assertion.pattern ?? "", "u");
      } catch (error) {
        return { description, passed: false, detail: `Invalid pattern: ${(error as Error).message}` };
      }
      return pattern.test(text)
        ? { description, passed: true }
        : { description, passed: false, detail: "The pattern did not match." };
    }
    const before = await readFileAtCommit(input.projectRoot, input.fixtureCommit, assertion.path);
    const after = await readFile(target).catch(() => null);
    const unchanged = before === null ? after === null : after !== null && before.equals(after);
    return unchanged
      ? { description, passed: true }
      : {
          description,
          passed: false,
          detail: before === null ? "The file was created." : after === null ? "The file was deleted." : "The file was changed.",
        };
  } catch (error) {
    return { description, passed: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
