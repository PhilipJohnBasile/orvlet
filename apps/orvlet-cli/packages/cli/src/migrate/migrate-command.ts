// `orvlet migrate` (specs/multi-repo-migration-pipeline.md): one agent migration across local
// repositories in dependency order, each on its own branch, checked and committed, stopping at the
// first failure. Each repository's session is its own `orvlet acp` process in that repository; this
// command never approves a tool call itself. Exit 0 when every repository is done, 1 on a failure or
// refusal, 2 for usage or specification errors.
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { localAcpCommand } from "../serve/acp-launch.js";
import { AcpSessionClient, type AcpPermissionRequest } from "../serve/acp-session.js";
import { askOnTerminal, denyAnswer, type ApprovalPolicy } from "../serve/terminal-approvals.js";
import { decideCheck, describePaths, runSandboxedCheck, type MigrationCheck } from "./migrate-check.js";
import {
  MigrationGitError,
  changedSinceBase,
  branchExists,
  changedPaths,
  commitPaths,
  createBranch,
  currentBranch,
  headCommit,
  requireRepositoryTop,
} from "./migrate-git.js";
import { snapshotChanges, snapshotRepository, type RepositorySnapshot } from "./migrate-snapshot.js";
import {
  migrationStatePath,
  readMigrationState,
  repositoryPrompt,
  writeMigrationState,
  type MigrationRepositoryState,
  type MigrationState,
} from "./migrate-state.js";


export interface MigrateCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
}

export const MIGRATE_USAGE = `Usage: orvlet migrate run --spec <migration.yaml|.json> [--approvals deny|ask] [--approve-checks] [--resume] [--json]
       orvlet migrate status --spec <migration.yaml|.json> [--json]

Runs one agent migration across local Git repositories in the listed order, each on its own branch,
checked by the repository's check command and committed. Stops at the first failure. Nothing is pushed.
`;

class UsageError extends Error {}

interface Options {
  action: "run" | "status";
  spec: string;
  approvals: ApprovalPolicy;
  /** The user approves the specification's checks for this run (never changed check inputs). */
  approveChecks: boolean;
  resume: boolean;
  json: boolean;
}

function parseOptions(argv: readonly string[]): Options {
  const [action, ...rest] = argv;
  if (action !== "run" && action !== "status") throw new UsageError(MIGRATE_USAGE);
  const options: Partial<Options> & { action: Options["action"] } = { action, approvals: "deny", approveChecks: false, resume: false, json: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    const value = () => {
      const next = rest[index + 1];
      if (next === undefined) throw new UsageError(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    if (arg === "--spec") options.spec = value();
    else if (arg === "--approvals") {
      const policy = value();
      if (policy !== "deny" && policy !== "ask") throw new UsageError("--approvals is deny or ask.");
      options.approvals = policy;
    } else if (arg === "--resume" && action === "run") options.resume = true;
    else if (arg === "--approve-checks" && action === "run") options.approveChecks = true;
    else if (arg === "--json") options.json = true;
    else throw new UsageError(`Unknown option: ${arg}`);
  }
  if (!options.spec) throw new UsageError("Pass --spec <file>.");
  return options as Options;
}

export async function runMigrateCommand(context: MigrateCommandContext): Promise<number> {
  if (context.argv[0] === "--help" || context.argv[0] === "-h" || context.argv.length === 0) {
    context.stdout.write(MIGRATE_USAGE);
    return context.argv.length === 0 ? 2 : 0;
  }
  let options: Options;
  let specPath: string;
  let spec: import("@orvlet/bootstrap/migration-spec").MigrationSpec;
  try {
    options = parseOptions(context.argv);
    specPath = await realpath(resolve(context.cwd(), options.spec));
    const { parseMigrationSpec } = await import("@orvlet/bootstrap/migration-spec");
    spec = parseMigrationSpec(await readFile(specPath, "utf8"), specPath);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const statePath = migrationStatePath(context.env, specPath);
  const print = (state: MigrationState) => {
    if (options.json) context.stdout.write(`${JSON.stringify({ type: "state", ...state })}\n`);
    else for (const entry of state.repositories) context.stdout.write(`${entry.status.padEnd(9)} ${entry.path}${entry.commit ? ` ${entry.commit.slice(0, 12)}` : ""}${entry.error ? ` (${entry.error})` : ""}\n`);
  };
  if (options.action === "status") {
    const state = await readMigrationState(statePath);
    if (!state) {
      context.stdout.write(options.json ? `${JSON.stringify({ type: "state", none: true })}\n` : "No migration has run for this specification.\n");
      return 0;
    }
    print(state);
    return 0;
  }
  // Resolve every repository before anything changes.
  const repositories: string[] = [];
  try {
    for (const entry of spec.repositories) {
      const top = await requireRepositoryTop(resolve(dirname(specPath), entry.path), context.env);
      if (repositories.includes(top)) throw new UsageError(`${top} is listed twice.`);
      repositories.push(top);
    }
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const branch = spec.branch ?? `orvlet/migrate/${spec.name}`;
  const existing = await readMigrationState(statePath);
  if (existing && !options.resume) {
    context.stderr.write(`A migration state exists; pass --resume to continue or delete ${statePath}\n`);
    return 1;
  }
  if (existing && (existing.branch !== branch || existing.repositories.map((entry) => entry.path).join("\0") !== repositories.join("\0"))) {
    context.stderr.write(`The specification changed since the stored migration (${statePath}); delete it to start over.\n`);
    return 1;
  }
  const state: MigrationState = existing ?? {
    version: 1,
    name: spec.name,
    spec: specPath,
    branch,
    repositories: repositories.map((path) => ({ path, status: "pending" })),
  };
  await writeMigrationState(statePath, state);
  const save = () => writeMigrationState(statePath, state);
  const log = (text: string) => (options.json ? undefined : context.stderr.write(`${text}\n`));

  for (const [index, entry] of state.repositories.entries()) {
    if (entry.status === "committed" || entry.status === "unchanged") continue;
    const repoSpec = spec.repositories[index]!;
    const name = basename(entry.path);
    // A refused repository resumes on its branch too (for example to confirm its check on a terminal).
    const resuming = entry.status === "failed" || entry.status === "running" || entry.status === "refused";
    log(`[${index + 1}/${state.repositories.length}] ${name}`);
    try {
      if (resuming && (await currentBranch(entry.path, context.env)) === branch) {
        // Continue on the repository's own branch; its earlier changes stay.
      } else {
        if ((await changedPaths(entry.path, context.env)).length > 0) {
          Object.assign(entry, { status: "refused", error: `${entry.path} has uncommitted changes; commit or stash them first.` });
          await save();
          break;
        }
        if (await branchExists(entry.path, branch, context.env)) {
          Object.assign(entry, { status: "refused", error: `The branch ${branch} already exists in ${entry.path}.` });
          await save();
          break;
        }
        entry.base = await headCommit(entry.path, context.env);
        await createBranch(entry.path, branch, context.env);
      }
      Object.assign(entry, { status: "running", error: undefined, checkOutput: undefined, checkChangedFiles: undefined });
      await save();
      const beforeAgent = await snapshotRepository(entry.path);
      const turn = await runAgentTurn(context, options, spec, entry.path, repositoryPrompt({
        migrationPrompt: spec.prompt,
        ...(repoSpec.prompt ? { repositoryPrompt: repoSpec.prompt } : {}),
        repositoryName: name,
        upstream: state.repositories.slice(0, index),
      }));
      entry.sessionId = turn.sessionId;
      if (turn.stopReason !== "end_turn") {
        Object.assign(entry, { status: "failed", error: turn.error ?? `The agent turn ended with ${turn.stopReason}.` });
        await save();
        break;
      }
      // Git's view of the agent's changes, taken before any check runs: exactly these are committed.
      const changed = await changedPaths(entry.path, context.env);
      if (repoSpec.check) {
        const outcome = await runCheck(context, options, repoSpec.check, entry, {
          beforeAgent,
          resumed: resuming,
          gitChanged: changed,
        });
        if (outcome) {
          Object.assign(entry, outcome);
          await save();
          break;
        }
      }
      if (changed.length === 0) {
        Object.assign(entry, { status: "unchanged", changedFiles: [] });
      } else {
        const commit = await commitPaths(entry.path, changed, `${spec.name}: automated migration`, context.env);
        Object.assign(entry, { status: "committed", commit, changedFiles: changed });
      }
      if (entry.checkChangedFiles?.length) log(`  The check changed ${describePaths(entry.checkChangedFiles)}, left uncommitted.`);
      await save();
    } catch (error) {
      Object.assign(entry, {
        status: "failed",
        error: error instanceof MigrationGitError || error instanceof Error ? error.message : String(error),
      });
      await save();
      break;
    }
  }
  print(state);
  return state.repositories.every((entry) => entry.status === "committed" || entry.status === "unchanged") ? 0 : 1;
}

/**
 * Decides and runs one repository's check (specs/multi-repo-migration-pipeline.md, "Checks").
 * Returns the repository's final state when the pipeline stops here, or undefined to commit; the
 * files the check changed without touching the agent's are recorded in `entry.checkChangedFiles`.
 */
async function runCheck(
  context: MigrateCommandContext,
  options: Options,
  check: MigrationCheck,
  entry: MigrationRepositoryState,
  input: { beforeAgent: RepositorySnapshot; resumed: boolean; gitChanged: readonly string[] },
): Promise<Partial<MigrationRepositoryState> | undefined> {
  const afterAgent = await snapshotRepository(entry.path);
  const agentFiles = snapshotChanges(input.beforeAgent, afterAgent);
  const sinceBase = entry.base ? await changedSinceBase(entry.path, entry.base, context.env) : [...input.gitChanged];
  // An earlier attempt's changes, or a record too large to compare, cannot be listed: always ask.
  const agentChanges = input.resumed || agentFiles === null ? null : [...new Set([...agentFiles, ...sinceBase])].sort();
  const decision = await decideCheck({
    approvals: options.approvals,
    approveChecks: options.approveChecks,
    agentChanges,
    describe: `\`${[check.command, ...(check.args ?? [])].join(" ")}\` in ${entry.path}`,
    terminal: (context.stdin as NodeJS.ReadStream).isTTY ? { stdin: context.stdin, stderr: context.stderr } : null,
  });
  if (!decision.run) return { status: "refused", error: decision.message };
  const headBefore = await headCommit(entry.path, context.env);
  const result = await runSandboxedCheck(check, entry.path, context.env);
  if (!result.ok) return { status: "failed", error: result.message, checkOutput: result.output };
  if ((await headCommit(entry.path, context.env)) !== headBefore) {
    return { status: "refused", error: "The check changed the branch's commits; nothing was committed." };
  }
  const checkFiles = snapshotChanges(afterAgent, await snapshotRepository(entry.path));
  if (checkFiles === null) return { status: "refused", error: "The repository is too large to tell what the check changed; nothing was committed." };
  const overlap = checkFiles.filter((path) => input.gitChanged.includes(path));
  if (overlap.length > 0) {
    return { status: "refused", error: `The check changed files the agent changed: ${describePaths(overlap)}; nothing was committed.` };
  }
  if (checkFiles.length > 0) entry.checkChangedFiles = checkFiles.slice(0, 50);
  return undefined;
}

async function runAgentTurn(
  context: MigrateCommandContext,
  options: Options,
  spec: import("@orvlet/bootstrap/migration-spec").MigrationSpec,
  cwd: string,
  prompt: string,
): Promise<{ sessionId: string; stopReason: string; error?: string }> {
  const out = (value: unknown) => context.stdout.write(`${JSON.stringify(value)}\n`);
  const permission = async (request: AcpPermissionRequest, signal: AbortSignal) => {
    if (options.json) out({ type: "approval_requested", cwd, title: request.title });
    else context.stderr.write(`[approval] ${request.title}\n`);
    return options.approvals === "ask" && (context.stdin as NodeJS.ReadStream).isTTY
      ? await askOnTerminal(request, { input: context.stdin, output: context.stderr }, signal)
      : denyAnswer(request);
  };
  const childLines: string[] = [];
  let client: AcpSessionClient;
  try {
    client = await AcpSessionClient.open(
      localAcpCommand(context.env, undefined, cwd),
      {
        cwd,
        mcpServers: [],
        clientName: "orvlet migrate",
        version: context.version,
        ...(spec.agent && spec.agent !== "default" ? { agentProfile: spec.agent } : {}),
      },
      {
        update: (update) => {
          if (options.json) return out({ type: update.sessionUpdate, cwd, ...update, sessionUpdate: undefined });
          if (update.sessionUpdate === "tool_call") context.stderr.write(`  [tool] ${String(update.title ?? update.toolCallId)}\n`);
        },
        permission,
        stderr: (line) => {
          childLines.push(line);
          if (childLines.length > 20) childLines.shift();
        },
      },
    );
  } catch (error) {
    return { sessionId: "", stopReason: "error", error: `The session could not start: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const mode = spec.mode ?? "edit";
    if (client.currentModeId !== mode) await client.setMode(mode);
    const stopReason = await client.prompt(prompt);
    return { sessionId: client.sessionId, stopReason };
  } catch (error) {
    return { sessionId: client.sessionId, stopReason: "error", error: error instanceof Error ? error.message : String(error) };
  } finally {
    await client.close();
  }
}
