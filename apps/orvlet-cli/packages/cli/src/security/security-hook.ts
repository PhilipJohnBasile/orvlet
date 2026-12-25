// `orvlet security hook show|install|remove` (specs/security-gate.md, "Pre-commit hook"; ledger row
// 1666): a Git pre-commit hook that runs `orvlet security scan --staged`. The script is shown before
// it is installed, an existing hook that is not Orvlet's is never replaced without --force and a
// confirmation (it is kept as a backup and restored on remove), and the hook holds no credentials.
import { chmod, lstat, readFile, rename, rm, writeFile, mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { parseSecurityGateThreshold, type SecurityGateThreshold } from "@orvlet/core";
import { ReviewSourceError, runGitCommand, type RunGit } from "../review/git-diff.js";

export const SECURITY_HOOK_MARKER = "# orvlet-security-hook v1";
export const SECURITY_HOOK_BACKUP_SUFFIX = ".orvlet-backup";

export interface SecurityHookOptions {
  failOn: SecurityGateThreshold;
  withReview: boolean;
  maxSeconds: number;
  /** How the hook starts this CLI when `orvlet` is not on PATH: the Node executable and the CLI script. */
  fallback: { execPath: string; scriptPath?: string; runAsNode?: boolean };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/** The hook script. POSIX sh; it passes Git's environment through and stores no secrets. */
export function renderSecurityHook(options: SecurityHookOptions): string {
  const scanArgs = ["security", "scan", "--staged", "--fail-on", options.failOn, ...(options.withReview ? ["--review", "--review-optional", "--max-seconds", String(options.maxSeconds)] : [])];
  // Installed from the desktop app, the CLI runs on Electron's own Node: the hook must start that
  // executable in Node mode, otherwise the commit would open a second app window.
  const fallback = [
    ...(options.fallback.runAsNode ? ["env", "ELECTRON_RUN_AS_NODE=1"] : []),
    ...[options.fallback.execPath, ...(options.fallback.scriptPath ? [options.fallback.scriptPath] : [])].map(shellQuote),
  ].join(" ");
  return [
    "#!/bin/sh",
    SECURITY_HOOK_MARKER,
    "# Installed by `orvlet security hook install`. Runs Orvlet's local security scan on the staged changes",
    "# and stops the commit when a finding reaches the threshold. Remove it with `orvlet security hook remove`;",
    "# skip it once with `git commit --no-verify`. Model credentials come from your environment, never from this file.",
    "if command -v orvlet >/dev/null 2>&1; then",
    `  exec orvlet ${scanArgs.join(" ")}`,
    "fi",
    `exec ${fallback} ${scanArgs.join(" ")}`,
    "",
  ].join("\n");
}

export function isOrvletSecurityHook(text: string): boolean {
  return text.split("\n").slice(0, 3).includes(SECURITY_HOOK_MARKER);
}

/**
 * The hooks folder Git uses, absolute: `core.hooksPath` from the repository's own config, else from
 * the user's global config, else `<common git dir>/hooks`.
 */
export async function resolveHooksDirectory(cwd: string, runGit: RunGit = runGitCommand): Promise<string> {
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], cwd);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") throw new ReviewSourceError(`Not a Git working tree: ${cwd}`);
  // Read Git runs hardened with hooks turned off (core.hooksPath=/dev/null), so `--git-path hooks`
  // would name that; the folder is resolved from the config files themselves instead.
  const top = await runGit(["rev-parse", "--show-toplevel"], cwd);
  const common = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (top.code !== 0 || common.code !== 0) throw new ReviewSourceError("Git did not report the repository folders.");
  const commonDir = common.stdout.trim();
  const local = await runGit(["config", "--file", join(commonDir, "config"), "--get", "core.hooksPath"], cwd);
  const configured =
    local.code === 0 && local.stdout.trim()
      ? local.stdout.trim()
      : (await runGit(["config", "--global", "--get", "core.hooksPath"], cwd)).stdout.trim();
  if (!configured || configured === "/dev/null") return join(commonDir, "hooks");
  return isAbsolute(configured) ? configured : resolve(top.stdout.trim(), configured);
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export interface SecurityHookContext {
  argv: readonly string[];
  cwd: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  fallback: SecurityHookOptions["fallback"];
  runGit?: RunGit;
  /** Tests answer the confirmation. */
  confirm?: (question: string) => Promise<boolean>;
}

async function ask(context: SecurityHookContext, question: string): Promise<boolean> {
  if (context.confirm) return await context.confirm(question);
  const reader = createInterface({ input: context.stdin, output: context.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

export async function runSecurityHookCommand(context: SecurityHookContext): Promise<number> {
  const [action, ...rest] = context.argv;
  const { values } = parseArgs({
    args: rest,
    strict: true,
    options: {
      "fail-on": { type: "string" },
      "with-review": { type: "boolean" },
      "max-seconds": { type: "string" },
      force: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
    },
  });
  const failOn = parseSecurityGateThreshold(values["fail-on"] ?? "high");
  if (!failOn || failOn === "none") {
    context.stderr.write("--fail-on must be high, medium or low for a hook.\n");
    return 2;
  }
  const maxSeconds = values["max-seconds"] === undefined ? 120 : Number(values["max-seconds"]);
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 3_600) {
    context.stderr.write("--max-seconds must be a whole number from 1 to 3600.\n");
    return 2;
  }
  const script = renderSecurityHook({ failOn, withReview: values["with-review"] === true, maxSeconds, fallback: context.fallback });
  const hooks = await resolveHooksDirectory(context.cwd, context.runGit);
  const hookPath = join(hooks, "pre-commit");
  const backupPath = `${hookPath}${SECURITY_HOOK_BACKUP_SUFFIX}`;
  const existing = await readOptional(hookPath);

  if (action === "show") {
    context.stdout.write(`${hookPath}${existing === undefined ? " (not installed)" : isOrvletSecurityHook(existing) ? " (Orvlet's hook is installed)" : " (another pre-commit hook is installed)"}\n\n${script}`);
    return 0;
  }
  if (action === "remove") {
    if (existing === undefined || !isOrvletSecurityHook(existing)) {
      context.stderr.write(existing === undefined ? "No pre-commit hook is installed.\n" : "The pre-commit hook is not Orvlet's; it was left unchanged.\n");
      return existing === undefined ? 0 : 1;
    }
    await rm(hookPath);
    if ((await readOptional(backupPath)) !== undefined) {
      await rename(backupPath, hookPath);
      context.stdout.write(`Removed Orvlet's pre-commit hook and restored the previous hook at ${hookPath}.\n`);
    } else {
      context.stdout.write(`Removed Orvlet's pre-commit hook at ${hookPath}.\n`);
    }
    return 0;
  }
  if (action !== "install") {
    context.stderr.write("Usage: orvlet security hook show|install|remove [--fail-on high|medium|low] [--with-review] [--max-seconds N] [--force] [--yes]\n");
    return 2;
  }
  const foreign = existing !== undefined && !isOrvletSecurityHook(existing);
  if (foreign && !values.force) {
    context.stderr.write(`A pre-commit hook that is not Orvlet's exists at ${hookPath}; nothing was changed. Pass --force to replace it (it is kept as ${backupPath} and restored by remove).\n`);
    return 1;
  }
  context.stdout.write(`This hook will be written to ${hookPath}:\n\n${script}\n`);
  if (!values.yes) {
    if (!context.confirm && !context.stdin.isTTY) {
      context.stderr.write("Pass --yes to install without a prompt.\n");
      return 1;
    }
    const question = foreign ? "Replace the existing pre-commit hook with this one? [y/N] " : "Install this hook? [y/N] ";
    if (!(await ask(context, question))) {
      context.stdout.write("Nothing was changed.\n");
      return 1;
    }
  }
  if (foreign) {
    const info = await lstat(backupPath).catch(() => undefined);
    if (info) {
      context.stderr.write(`A backup already exists at ${backupPath}; nothing was changed.\n`);
      return 1;
    }
    await rename(hookPath, backupPath);
  }
  await mkdir(hooks, { recursive: true });
  await writeFile(hookPath, script, { mode: 0o755 });
  await chmod(hookPath, 0o755);
  context.stdout.write(`Installed Orvlet's pre-commit hook at ${hookPath}.\n`);
  return 0;
}
