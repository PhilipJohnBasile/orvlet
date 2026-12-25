// Checks of `orvlet migrate` (specs/multi-repo-migration-pipeline.md, "Checks"): a check runs code
// the agent may have written, so it needs the user's approval, needs a terminal confirmation after
// any agent change, and runs in the command sandbox with a private temporary folder, the home
// folder's credential folders hidden, a minimal environment and no network.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { resolveSelfInvocation } from "../self-invocation.js";

export interface MigrationCheck {
  command: string;
  args?: string[];
  timeoutSeconds?: number;
}

const DEFAULT_CHECK_TIMEOUT_SECONDS = 600;
const OUTPUT_KEEP = 4096;
const MINIMAL_ENV_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG"];
const LISTED_PATHS = 10;

/** Credential folders and files below the home folder a check can neither read nor write. */
export const CHECK_HIDDEN_HOME_PATHS: readonly (readonly string[])[] = [
  [".ssh"],
  [".aws"],
  [".gnupg"],
  [".config", "gh"],
  [".config", "gcloud"],
  [".azure"],
  [".kube"],
  [".docker"],
  ["Library", "Keychains"],
  [".netrc"],
  [".git-credentials"],
];

/** The environment a check gets: a few names only (no tokens, proxies or ORVLET_* variables). */
export function minimalCheckEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (MINIMAL_ENV_NAMES.includes(key) || key.startsWith("LC_"))) result[key] = value;
  }
  return result;
}

/** "3 files (a, b, c)" with at most ten paths named. */
export function describePaths(paths: readonly string[]): string {
  const named = paths.slice(0, LISTED_PATHS).join(", ");
  const more = paths.length > LISTED_PATHS ? `, and ${paths.length - LISTED_PATHS} more` : "";
  return `${paths.length} ${paths.length === 1 ? "file" : "files"} (${named}${more})`;
}

export type CheckDecision = { run: true } | { run: false; message: string };

/**
 * Whether the check may run (the spec's "Approval" and "Any agent change counts"). `agentChanges`
 * is null when the agent changed something that cannot be listed (an earlier attempt, or a
 * repository too large to record), and an empty list when it changed nothing.
 */
export async function decideCheck(input: {
  approvals: "deny" | "ask";
  approveChecks: boolean;
  agentChanges: readonly string[] | null;
  describe: string;
  terminal: { stdin: NodeJS.ReadableStream; stderr: NodeJS.WritableStream } | null;
}): Promise<CheckDecision> {
  const changedAnything = input.agentChanges === null || input.agentChanges.length > 0;
  const what = input.agentChanges === null || input.agentChanges.length === 0
    ? "The agent changed this repository (in an earlier attempt, or more files than can be listed)"
    : `The agent changed ${describePaths(input.agentChanges)}`;
  const changed = changedAnything ? `${what}, which the check may run; review them and confirm` : null;
  if (input.approvals === "ask") {
    if (!input.terminal) return { run: false, message: "The check needs your approval, and there is no terminal to ask on." };
    const question = [
      changed ? `${changed}.` : null,
      `Run the check ${input.describe} in the sandbox (no network)? [y/N] `,
    ].filter(Boolean).join("\n");
    const prompt = createInterface({ input: input.terminal.stdin, output: input.terminal.stderr, terminal: false });
    try {
      const answer = (await prompt.question(question)).trim().toLowerCase();
      return answer === "y" || answer === "yes" ? { run: true } : { run: false, message: "The check was not approved." };
    } catch {
      return { run: false, message: "The check was not approved." };
    } finally {
      prompt.close();
    }
  }
  if (changed) return { run: false, message: `${changed} with --approvals ask on a terminal.` };
  if (!input.approveChecks) {
    return { run: false, message: "The check needs your approval: pass --approve-checks, or --approvals ask to be asked." };
  }
  return { run: true };
}

/**
 * Runs the check through `orvlet sandbox` (workspace-write, network off) in the repository, with a
 * private temporary folder in place of the shared ones and the home tool caches, and the home
 * folder's credential paths hidden. The private folder is removed afterwards.
 */
export async function runSandboxedCheck(
  check: MigrationCheck,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; message: string; output: string }> {
  const timeout = (check.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS) * 1000;
  const home = env.HOME?.trim() || homedir();
  const privateTmp = await mkdtemp(join(tmpdir(), "orvlet-migrate-check-"));
  const self = resolveSelfInvocation();
  const args = [
    ...self.prefixArgs,
    "sandbox",
    "--cwd", cwd,
    "--mode", "workspace-write",
    "--network", "off",
    "--private-tmp", privateTmp,
    ...CHECK_HIDDEN_HOME_PATHS.flatMap((segments) => ["--hide", join(home, ...segments)]),
    "--",
    check.command,
    ...(check.args ?? []),
  ];
  try {
    return await new Promise((done) => {
      execFile(
        self.file,
        args,
        { cwd, env: { ...minimalCheckEnv(env), ...self.env }, timeout, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const text = `${stdout}${stderr}`;
          const output = text.length > OUTPUT_KEEP ? text.slice(-OUTPUT_KEEP) : text;
          if (!error) return done({ ok: true, message: "The check passed.", output });
          const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
          if (failure.killed) return done({ ok: false, message: `The check did not finish within ${timeout / 1000} s.`, output });
          if (typeof failure.code === "number") return done({ ok: false, message: `The check exited with ${failure.code}.`, output });
          done({ ok: false, message: `The check could not run: ${failure.message}`, output });
        },
      );
    });
  } finally {
    await rm(privateTmp, { recursive: true, force: true });
  }
}
