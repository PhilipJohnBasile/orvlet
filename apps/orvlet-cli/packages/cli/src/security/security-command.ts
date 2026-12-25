// `orvlet security …` (specs/security-gate.md; ledger rows 1666 and 1667): `scan` (severity gate,
// JSON/SARIF), `hook` (Git pre-commit hook) and `campaign` (resumable scans of many repositories).
// Everything runs locally; the only network use is the user's own model provider for `--review`
// and a clone the user confirmed.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { SECURITY_GATE_EXIT } from "@orvlet/core";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { CLI_VERSION } from "../cli-version.js";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import {
  SECURITY_CAMPAIGN_MAX_CONCURRENCY,
  SECURITY_CAMPAIGN_MAX_REPOSITORIES,
  SECURITY_CAMPAIGN_VERSION,
  SecurityCampaignStore,
  formatCampaignSummary,
  isCloneUrl,
  markForRetry,
  newCampaignRepositories,
  newSecurityCampaignId,
  parseRepositoryList,
  runSecurityCampaign,
  securityCampaignsDirectory,
  type SecurityCampaign,
} from "./security-campaign.js";
import { runSecurityExposureCommand } from "./security-exposure-command.js";
import { runSecurityHookCommand } from "./security-hook.js";
import { parseSecurityScanArgs, runSecurityScan, runSecurityScanCommand } from "./security-scan-command.js";

export const SECURITY_USAGE = `Usage:
  orvlet security scan [--staged | --uncommitted | --tree | --base <ref> | --range <a>..<b>]
                       [--format text|json|sarif] [--output <file>] [--fail-on high|medium|low|none]
                       [--baseline <file>] [--review [--model <provider/model>] [--max-seconds N] [--max-cost USD] [--review-optional]]
  orvlet security hook show|install|remove [--fail-on high|medium|low] [--with-review] [--max-seconds N] [--force] [--yes]
  orvlet security exposure [--home <dir>] [--project <dir>] [--format text|json] [--fail-on high|medium|low|none]
  orvlet security campaign start --repo <path-or-url>... [--repos-file <file>] [--name <name>] [--concurrency N]
                                 [--allow-clone] [--yes] [-- <scan options>]
  orvlet security campaign resume|status <id> [--json]
  orvlet security campaign retry <id> --repo <path-or-url>...
  orvlet security campaign list

Exit codes of scan: 0 nothing at the threshold, 1 findings at or above it, 2 error.`;

export interface SecurityCommandEnvironment {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** How a hook starts this CLI when `orvlet` is not on PATH. */
  fallback: { execPath: string; scriptPath?: string; runAsNode?: boolean };
  pid: number;
  isAlive: (pid: number) => boolean;
}

async function confirm(ctx: RunContext, question: string): Promise<boolean> {
  const reader = createInterface({ input: ctx.stdin, output: ctx.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

const SOURCE_FLAGS = ["--staged", "--uncommitted", "--tree", "--base", "--range"];

/** A campaign scans each repository's whole tree unless its scan options name another source. */
export function campaignScanArgs(scanArgs: readonly string[]): string[] {
  const named = scanArgs.some((arg) => SOURCE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  return named ? [...scanArgs] : [...scanArgs, "--tree"];
}

/** Scan arguments a campaign stores: staged and uncommitted sources and --output are refused. */
function checkCampaignScanArgs(scanArgs: readonly string[]): void {
  const parsed = parseSecurityScanArgs(campaignScanArgs(scanArgs));
  if (parsed.output) throw new Error("--output is not available in a campaign; read results with campaign status --json.");
  if (parsed.source.kind === "staged" || parsed.source.kind === "uncommitted") {
    throw new Error("A campaign scans committed or working-tree content: use --tree (the default), --base or --range.");
  }
}

async function runCampaign(ctx: RunContext, argv: readonly string[], deps: RunDependencies, environment: SecurityCommandEnvironment): Promise<number> {
  const store = new SecurityCampaignStore(securityCampaignsDirectory(environment.env));
  const separator = argv.indexOf("--");
  const own = separator >= 0 ? argv.slice(0, separator) : [...argv];
  const scanArgs = separator >= 0 ? argv.slice(separator + 1) : [];
  const [action, ...rest] = own;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string", multiple: true },
      "repos-file": { type: "string" },
      name: { type: "string" },
      concurrency: { type: "string" },
      "allow-clone": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      json: { type: "boolean" },
    },
  });
  if (action === "list") {
    const campaigns = await store.list();
    if (values.json) ctx.stdout.write(`${JSON.stringify(campaigns.map(({ id, name, updatedAt, repositories }) => ({ id, name, updatedAt, repositories: repositories.length, done: repositories.filter((entry) => entry.status === "done").length })), null, 2)}\n`);
    else ctx.stdout.write(campaigns.length === 0 ? "No security campaigns.\n" : `${campaigns.map((campaign) => `${campaign.id}  ${campaign.name}  ${campaign.repositories.filter((entry) => entry.status === "done").length}/${campaign.repositories.length} done`).join("\n")}\n`);
    return 0;
  }
  let campaign: SecurityCampaign;
  if (action === "start") {
    const entries = [...(values.repo ?? [])];
    if (values["repos-file"]) entries.push(...parseRepositoryList(await readFile(values["repos-file"], "utf8")));
    if (entries.length === 0) throw new Error("Name at least one repository with --repo or --repos-file.");
    if (entries.length > SECURITY_CAMPAIGN_MAX_REPOSITORIES) throw new Error(`At most ${SECURITY_CAMPAIGN_MAX_REPOSITORIES} repositories.`);
    const concurrency = values.concurrency === undefined ? 2 : Number(values.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > SECURITY_CAMPAIGN_MAX_CONCURRENCY) {
      throw new Error(`--concurrency must be a whole number from 1 to ${SECURITY_CAMPAIGN_MAX_CONCURRENCY}.`);
    }
    checkCampaignScanArgs(scanArgs);
    const urls = entries.filter(isCloneUrl);
    if (urls.length > 0) {
      if (!values["allow-clone"]) throw new Error(`${urls.length} entr${urls.length === 1 ? "y is a clone URL" : "ies are clone URLs"}; pass --allow-clone to clone ${urls.length === 1 ? "it" : "them"} (you are asked first).`);
      ctx.stdout.write(`These repositories will be cloned (shallow) into Orvlet's campaign folder:\n${urls.map((url) => `  ${url}`).join("\n")}\n`);
      if (!values.yes) {
        if (!ctx.stdin.isTTY) throw new Error("Pass --yes to clone without a prompt.");
        if (!(await confirm(ctx, "Clone them? [y/N] "))) {
          ctx.stdout.write("Nothing was started.\n");
          return 1;
        }
      }
    }
    const now = Date.now();
    const id = newSecurityCampaignId(now);
    campaign = {
      version: SECURITY_CAMPAIGN_VERSION,
      id,
      name: values.name ?? `Security campaign ${id}`,
      createdAt: now,
      updatedAt: now,
      concurrency,
      scanArgs,
      repositories: newCampaignRepositories(entries, environment.cwd, store.clonesDirectory(id)),
    };
    await store.write(campaign);
    ctx.stdout.write(`Started campaign ${id}.\n`);
  } else if (action === "resume" || action === "status" || action === "retry") {
    const id = positionals[0];
    if (!id) throw new Error(`Name the campaign: orvlet security campaign ${action} <id>`);
    campaign = await store.read(id);
    if (action === "status") {
      ctx.stdout.write(values.json ? `${JSON.stringify(campaign, null, 2)}\n` : formatCampaignSummary(campaign));
      return 0;
    }
    if (action === "retry") {
      const retried = markForRetry(campaign, values.repo ?? [], environment.cwd);
      if (retried.matched === 0) throw new Error("Name the repositories to retry with --repo; none of them is part of this campaign.");
      campaign = retried.campaign;
      await store.write(campaign);
    }
  } else {
    ctx.stderr.write(`${SECURITY_USAGE}\n`);
    return SECURITY_GATE_EXIT.error;
  }

  const release = await store.lock(campaign.id, environment.pid, environment.isAlive);
  try {
    const stored = campaignScanArgs(campaign.scanArgs);
    const finished = await runSecurityCampaign({
      store,
      campaign,
      clone: async (url, target) => {
        // A clone the user confirmed is a user action: the user's own credentials and transports
        // apply; the cloned repository's programs are not trusted (specs/git-hardening.md).
        const result = await runHardenedGit(environment.cwd, ["clone", "--depth", "1", "--no-tags", "--", url, target], {
          trust: "user-action",
          timeoutMs: 600_000,
        });
        if (result.exitCode !== 0 || result.abnormal) throw new Error(`git clone failed (exit code ${String(result.exitCode)}).`);
      },
      scan: async (repository) => {
        const report = await runSecurityScan({ cwd: repository.path, args: parseSecurityScanArgs(stored), deps, version: CLI_VERSION });
        return {
          exitCode: report.exitCode,
          counts: report.counts,
          blocking: report.blocking,
          findings: report.findings.map(({ file, line, severity, rule, message, fingerprint }) => ({ file, line, severity, rule, message, fingerprint })),
          filesScanned: report.filesScanned,
          ...(report.review?.costUsd === undefined ? {} : { costUsd: report.review.costUsd }),
          ...(report.exitCode === SECURITY_GATE_EXIT.error ? { error: report.review?.message ?? "The scan did not finish." } : {}),
        };
      },
      onProgress: (repository) => {
        if (repository.status === "running") ctx.stderr.write(`Scanning ${repository.url ?? repository.path}…\n`);
      },
    });
    ctx.stdout.write(values.json ? `${JSON.stringify(finished, null, 2)}\n` : formatCampaignSummary(finished));
    return finished.repositories.some((repository) => repository.status === "failed") ? SECURITY_GATE_EXIT.error : SECURITY_GATE_EXIT.pass;
  } finally {
    await release();
  }
}

/** The CLI entry: this process's folder, environment, executable and process liveness. */
export async function runSecurityCommandFromCli(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  return await runSecurityCommand(ctx, argv, deps, {
    cwd: (deps.cwd ?? process.cwd)(),
    env: deps.env ?? process.env,
    fallback: {
      execPath: process.execPath,
      ...(process.argv[1] ? { scriptPath: process.argv[1] } : {}),
      // Running on Electron in Node mode (the desktop's agent): the hook must start it the same way.
      ...(process.versions.electron ? { runAsNode: true } : {}),
    },
    pid: process.pid,
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  });
}

export async function runSecurityCommand(
  ctx: RunContext,
  argv: readonly string[],
  deps: RunDependencies,
  environment: SecurityCommandEnvironment,
): Promise<number> {
  const [subcommand, ...rest] = argv;
  try {
    if (subcommand === "scan") return await runSecurityScanCommand(ctx, rest, deps, CLI_VERSION, environment.cwd);
    if (subcommand === "hook") {
      return await runSecurityHookCommand({ argv: rest, cwd: environment.cwd, stdin: ctx.stdin, stdout: ctx.stdout, stderr: ctx.stderr, fallback: environment.fallback });
    }
    if (subcommand === "exposure") return await runSecurityExposureCommand(ctx, rest, environment.cwd);
    if (subcommand === "campaign") return await runCampaign(ctx, rest, deps, environment);
    if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
      ctx.stdout.write(`${SECURITY_USAGE}\n`);
      return 0;
    }
    ctx.stderr.write(`Unknown security subcommand: ${subcommand}\n\n${SECURITY_USAGE}\n`);
    return SECURITY_GATE_EXIT.error;
  } catch (error) {
    ctx.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return SECURITY_GATE_EXIT.error;
  }
}
