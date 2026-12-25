// ============================================================
// World read (boundary B of executeWorldRead)
// ============================================================
// Split from workflow-driver.ts. The driver side handles the actor session, turn scheduling and submit bridge;
// this side turns a given (op, args) into a real read-only observation—the only contact between the two is
// {@link executeWorldRead}, and this half does not touch the session, the model or the journal.
//
// Three things here and only here:
//   1. **each of op Number and real exam**. Boundary A of `worldRead(siteId, op, args)` Only promises
//      "Sending according to the location"(lowering Not to see op), therefore"a pattern / a base ref How long it looks"
//      to this side.
//   2. **The maximum execution**. The package is in a package (`@orvlet/dynamic-workflow` of WORLD_READ_CAPS), performed here,
//      Only this side can "not produced" — let ripgrep in 2000 the line
//      stops, rather than materialize a million again.
//   3. **git The fixed argv**. Built in workflow-git-world-read.ts (and pure, spawn in here.

import { webFetchReceiptsForSessions } from "@orvlet/core";
import { worldClassify, worldDecide } from "./workflow-world-model-read.js";
import {
  isAbsolute as isAbsolutePath,
  relative as relativePath,
  resolve as resolvePath,
  sep,
} from "node:path";
import type { ExecutionPort, ExecutionSandboxPolicy, FileSystemPort } from "@orvlet/contracts";
import { hardenedEnvOverlay, prepareHardenedGit } from "@orvlet/shared/node/hardened-git";
import { WORLD_READ_CAPS, WorkflowError, type WorldReadOp } from "@orvlet/dynamic-workflow";
import type { WorkflowWebFetchReceipt } from "./workflow-world-receipt-types.js";
export type { WorkflowWebFetchReceipt };
import { worldGate, type WorkflowGatePort } from "./workflow-world-gate.js";
import {
  capExceeded,
  worldReadOptionalCount,
  worldReadOptionalStringArgs,
  worldReadStringArgs,
  worldRunArgs,
} from "./workflow-world-read-arguments.js";
import {
  GIT_SHOW_PREFIX_ARGV,
  GIT_STATUS_ARGV,
  gitChangedFilesPlan,
  gitDiffArgv,
  gitLogArgv,
  parseGitLog,
  parseGitPathList,
  parseGitShowPrefix,
  parseGitStatusPorcelainV2,
  type GitCommitResult,
  type GitStatusResult,
} from "./workflow-git-world-read.js";

/**
 * Workflow `git.*` reads and `world.run` commands always run under the private-state guard on macOS
 * (specs/command-sandbox.md): they are started by model-written workflow code, so neither they nor a
 * program repository configuration names may reach Orvlet's private state.
 */
export const WORKFLOW_PRIVATE_STATE_GUARD: ExecutionSandboxPolicy = { enabled: false, privateStateGuard: true };

/** The ports and reference catalogues that the world needs to read ( driver deps of one group). */
export interface WorldReadDeps {
  /** files.glob / files.read / files.grep The falling file system port. */
  readonly fileSystemPort: FileSystemPort;
  /** git.* The sub-processes of the port are executed ( cwd = Workspace root. */
  readonly executionPort: ExecutionPort;
  /** Routes of analysis and relative ratio ( workspace The root). */
  readonly cwd: string;
  /**
   * The approved command set for world.run (compiled from the letter volume, cmd collection and confirmation shown in the window). **Absence refuses all world.run** (fail-closed):
   * The authorized empty set and the "forgotten connection" must be
   * equally safe, and the replay here is just defense in depth — true
   * authorization
   * It occurs during the composition period + submit confirmation.
   */
  readonly declaredRunCommands?: ReadonlySet<string>;
  /**
   * `model.decide` (specs/typed-decisions.md): one typed decision with the parent task's model.
   * Absent (snippets, tests without a runtime) rejects the op.
   */
  readonly decide?: WorkflowDecidePort;
  /**
   * `model.classify` (specs/content-policy-classification.md): classify content under a policy file
   * of the workspace. Absent rejects the op.
   */
  readonly classify?: WorkflowClassifyPort;
  /**
   * `web.fetchReceipts()` (specs/dynamic-workflows.md, "WebFetch receipts"): the WebFetch calls of
   * this run's actors. Absent (snippets, tests without a driver) rejects the op.
   */
  readonly webFetchReceipts?: () => readonly WorkflowWebFetchReceipt[];
  /**
   * `world.gate` (specs/workflow-approval-gates.md): asks the human to release a step's output. Resolves true
   * only when the human allows it. Absent (snippets, tests, no human surface) rejects the op: fail closed.
   */
  readonly gate?: WorkflowGatePort;
}

/** The WebFetch receipts of the given actor sessions (session id → actor name), with the actor's name. */
export function actorWebFetchReceipts(actorNames: ReadonlyMap<string, string>): WorkflowWebFetchReceipt[] {
  return webFetchReceiptsForSessions(actorNames.keys()).map(({ sessionId, ...receipt }) => ({
    actor: actorNames.get(sessionId) ?? "",
    ...receipt,
  }));
}

export type { WorkflowClassifyPort, WorkflowDecidePort } from "./workflow-world-model-read.js";
import type { WorkflowClassifyPort, WorkflowDecidePort } from "./workflow-world-model-read.js";

/**
 * by op from**Location of Parameters**Take and perform a world reading. Boundary A Only promises"Sending according to the location"
 * (lowering not to see op), so each op the number and type of test is
 * here — this side is known
 * "a pattern / a base ref How long it looks"on that side.
 * The form does not match all structures `DriverError` Rejecting the nod, never silently pushing: one `String(undefined)`
 * It was silent `"undefined"` The path will read an ununderstood failure, not a mistake that can be changed.
 *
 * Declaration is `async` It is intended: the error of the real-school exam must be made**The Node promise Refusing**. Synchronization of mistakes
 * `engine.worldRead` The engine is in access journal Only after `.then(...)`), Leave one forever
 * running of the nodes.
 */
export async function executeWorldRead(
  deps: WorldReadDeps,
  op: WorldReadOp,
  args: unknown[],
): Promise<unknown> {
  switch (op) {
    case "glob":
      return await worldGlob(deps, worldReadStringArgs(op, args, ["pattern"])[0]!);
    case "read":
      return await worldRead(deps, worldReadStringArgs(op, args, ["path"])[0]!);
    case "grep": {
      const [pattern, glob] = worldReadOptionalStringArgs(op, args, ["pattern"], ["glob"]);
      return await worldGrep(deps, pattern!, glob);
    }
    case "git-changed-files": {
      const [base] = worldReadOptionalStringArgs(op, args, [], ["base"]);
      return await gitChangedFiles(deps, base);
    }
    case "git-diff": {
      const [base, path] = worldReadOptionalStringArgs(op, args, [], ["base", "path"]);
      return await gitDiff(deps, base, path);
    }
    case "git-status": {
      // No of op: `names` for the empty"rightly 0 A real", A number of people still failed.
      worldReadStringArgs(op, args, []);
      return await gitStatus(deps);
    }
    case "git-log":
      return await gitLog(deps, worldReadOptionalCount(op, args, "count"));
    case "run":
      return await worldRun(deps, args);
    case "decide":
      return await worldDecide({ ...deps, assertWithinWorkspace }, args);
    case "classify":
      return await worldClassify({ ...deps, assertWithinWorkspace }, args);
    case "gate": return await worldGate(deps.gate, args);
    case "web-fetch-receipts": {
      if (args.length !== 0) throw new WorkflowError("DriverError", "web.fetchReceipts takes no arguments.");
      if (!deps.webFetchReceipts) throw new WorkflowError("DriverError", "web.fetchReceipts is not available here.");
      return deps.webFetchReceipts().map((receipt) => ({ ...receipt }));
    }
    default: {
      // op Words by world-read Registration suggests: Adding a new line and not attached here, will fall here loudly fail.
      const unknownOp: never = op;
      throw new WorkflowError("DriverError", `Unsupported world-read op "${String(unknownOp)}".`);
    }
  }
}

/**
 * `files.glob(pattern)`: by FileSystemPort of searchFiles, to one facade The form of promise.
 *
 * Three steps to one are all from the port meaning and facade failure
 * of promises — port results cannot be delivered.
 * The port is for UI of Glob Designed by the tool: absolute path, mtime Decrease and default 100 Closed the article.
 *
 * - **cap+1 Refusing**(and worldGrep The same usual method): the default cutting of the port has entered into force, once 5000 file
 *   of glob Only delivered 2%, The wrong view will enter journal being resume to reinstall. cap Return to WORLD_READ_CAPS
 *   All, right cap No distinction"exactly the"and"was cut off", I need more one.
 * - **Workspace relativity**: Absolute path allows scripts to press workspace relative to the prefix (`startsWith("apps/…")`)
 *   All is empty, take it 6 The road is silent 1 the road; grep/git It has been relativized glob That is the network.
 * - **The dictionary is rearranged**: mtime whenever the document is
 *   written, journaled the value must be determined — the same script twice
 *   The submission should not be out in different sequence. refusing the word is guaranteed to be here in the hand must be the full amount of matching, rearrangement is complete.
 */
async function worldGlob(deps: WorldReadDeps, pattern: string): Promise<string[]> {
  const cap = WORLD_READ_CAPS.globMaxFiles;
  const result = await deps.fileSystemPort.searchFiles({
    path: deps.cwd,
    pattern,
    maxResults: cap + 1,
  });
  if (result.files.length > cap || result.truncated) {
    throw capExceeded(`files.glob: over ${cap} files match (the cap). Narrow the pattern.`);
  }
  return result.files.map((path) => toWorkspaceRelative(deps.cwd, path)).sort();
}

/**
 * `files.read(path)`: After the absolute path**Make sure it’s still in the workspace**, Return to the port.
 *
 * Why this check is now completed: in `git.*` Before the land, the path to which it can enter is the scripture itself written
 * The cross-border is a clear cross. `git.*` it is the first **can
 * produce** the language of the path — `changedFiles() → files.read(p)`
 * It is the most obvious combination of the two lines, and git The original output will be brought when the workspace is a repository subdirectories `../` the pre-sign. git on that side
 * already used pathspec The range is in the workspace, and the check is the same constant drop point at the other end: one original
 * Obviously, the combination should not be a hole.
 */
async function worldRead(deps: WorldReadDeps, arg: string): Promise<string> {
  const path = assertWithinWorkspace("read", deps.cwd, arg);
  const result = await deps.fileSystemPort.readTextFile({ path });
  return result.content;
}

/**
 * `files.grep(pattern, glob?)`: by FileSystemPort of searchText (ripgrep The word).
 *
 * **headLimit take cap + 1**, This is the only non-obvious line of the method. The upper limit is:"Over the fate cap and rejected",
 * The port will only be headLimit cut off — so just take cap there will
 * be a differential result: cap in order, it is possible
 * exactly the cap Article (will be released), or may be cut back a million articles (will refuse)
 * Disagreement is eliminated: get cap+1 It means that it is clear that it is flowing, and the cost remains only one record, not having to materialize the whole set of results.
 * `truncated` It is the second line of the same judgment (if the port is cut off for other reasons, we are not in the hands of the complete result).
 */
async function worldGrep(
  deps: WorldReadDeps,
  pattern: string,
  glob: string | undefined,
): Promise<GrepMatch[]> {
  const cap = WORLD_READ_CAPS.grepMaxMatches;
  const result = await deps.fileSystemPort.searchText({
    path: deps.cwd,
    pattern,
    ...(glob === undefined ? {} : { glob }),
    outputMode: "content",
    showLineNumbers: true,
    headLimit: cap + 1,
  });
  if (result.entries.length > cap || result.truncated) {
    throw capExceeded(
      `files.grep: over ${cap} matches (the cap). Narrow the pattern or add a glob.`,
    );
  }
  const matches: GrepMatch[] = [];
  for (const entry of result.entries) {
    // content In the mode, each line has a line number and a line text; the one that is missing is not one content in the line (e.g. the port in the line)
    // Other of outputMode It is the number that is produced down, jumping and not filling 0 / "" Create a false life.
    if (entry.lineNumber === undefined || entry.text === undefined) continue;
    matches.push({
      path: toWorkspaceRelative(deps.cwd, entry.path),
      line: entry.lineNumber,
      text: entry.text,
    });
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(matches), "utf8");
  if (serializedBytes > WORLD_READ_CAPS.grepMaxSerializedBytes) {
    throw capExceeded(
      `files.grep: result is ${serializedBytes} bytes, over the ` +
        `${WORLD_READ_CAPS.grepMaxSerializedBytes}-byte cap. Narrow the pattern or add a glob.`,
    );
  }
  return matches;
}

// ——————————————————————————————— Internal: git.* world-read ———————————————————————————————

/**
 * Running one git Order and Return stdout. argv by workflow-git-world-read.ts **The construction**(a fixed number,
 * never shell This method is only responsible for giving it to the port and reaching failure to a percentage node grade `DriverError`.
 *
 * `maxInlineBytes` by the calling party to: git.diff To make the limit detection (with grep of cap+1 The method,
 * The rest op With a sufficiently large lack of value.
 */
async function runGit(
  deps: WorldReadDeps,
  op: WorldReadOp,
  argv: readonly string[],
  maxInlineBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  // Hardened at `read` (specs/git-hardening.md): the absolute Git, the hardened argv and an
  // environment overlay that drops inherited GIT_* variables. The port keeps its own sandbox settings.
  const prepared = await prepareHardenedGit(deps.cwd, argv, { trust: "read" });
  await prepared.verify();
  const result = await deps.executionPort.run({
    command: { mode: "argv", file: prepared.file, args: prepared.args },
    cwd: deps.cwd,
    env: hardenedEnvOverlay(prepared),
    outputLimit: { maxInlineBytes },
    sandbox: WORKFLOW_PRIVATE_STATE_GUARD,
  });
  if (result.status !== "completed" || (result.exitCode ?? 0) !== 0) {
    // git Lack, no warehouse, bad ref Go all here**can catch of** DriverError rather than run grade
    // Failure makes the script passable try/catch Changed files.glob.
    const detail = firstLine(result.stderr.text) || firstLine(result.stdout.text) || result.status;
    throw new WorkflowError(
      "DriverError",
      `git ${argv.join(" ")} failed (${result.status}, exit=${result.exitCode ?? "n/a"}): ${detail}`,
    );
  }
  return {
    text: result.stdout.text,
    bytes: result.stdout.bytes,
    truncated: result.stdout.truncated,
  };
}

/**
 * Workspace prefix relative to repository root (repository is an empty string). The path on the line is always repositoary relative, stripping this prefix
 * It is facade The promised workspace relative path (see workflow-git-world-read.ts The top export agreement 2).
 *
 * Every reading is asked once without cache: once `rev-parse` It is mil-second, and the world read by site×ordinal
 * It only happened once journal, Not on any heat path. in return, this side is completely unconditional.
 */
async function gitWorkspacePrefix(deps: WorldReadDeps, op: WorldReadOp): Promise<string> {
  const out = await runGit(deps, op, GIT_SHOW_PREFIX_ARGV, GIT_TEXT_OUTPUT_BYTES);
  return parseGitShowPrefix(out.text);
}

async function gitChangedFiles(deps: WorldReadDeps, base: string | undefined): Promise<string[]> {
  // First to build argv: base Unlawful time should be**Run any git beforehand**and rejected.
  const plans = gitChangedFilesPlan(base);
  const prefix = await gitWorkspacePrefix(deps, "git-changed-files");
  const paths: string[] = [];
  for (const plan of plans) {
    const out = await runGit(deps, "git-changed-files", plan.argv, GIT_TEXT_OUTPUT_BYTES);
    paths.push(...parseGitPathList(out.text, prefix));
  }
  // and aggregate and rebound: two commands can report the same path, and journal This is the value, so it must be
  // Depending on the content, not depending on the two commands who first returns.
  return [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function gitDiff(
  deps: WorldReadDeps,
  base: string | undefined,
  path: string | undefined,
): Promise<string> {
  const cap = WORLD_READ_CAPS.gitDiffMaxBytes;
  // cap + 1: same grep the reason — "exactly the cap byth" and "was cut
  // off" must be distinguished.
  const out = await runGit(deps, "git-diff", gitDiffArgv(base, path), cap + 1);
  if (out.bytes > cap || out.truncated) {
    throw capExceeded(
      `git.diff: output is ${out.bytes} bytes, over the ${cap}-byte cap. Pass a path to narrow.`,
    );
  }
  return out.text;
}

async function gitStatus(deps: WorldReadDeps): Promise<GitStatusResult> {
  const prefix = await gitWorkspacePrefix(deps, "git-status");
  const out = await runGit(deps, "git-status", GIT_STATUS_ARGV, GIT_TEXT_OUTPUT_BYTES);
  return parseGitStatusPorcelainV2(out.text, prefix);
}

async function gitLog(deps: WorldReadDeps, count: number): Promise<GitCommitResult[]> {
  const out = await runGit(deps, "git-log", gitLogArgv(count), GIT_TEXT_OUTPUT_BYTES);
  return parseGitLog(out.text);
}

// ——————————————————————————————— Internal: world.run ———————————————————————————————

/** `world.run` The return value. authority declares that FACADE_DTS in `declare interface WorldRunResult`. */
interface WorldRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * `world.run(cmd, args?, opts?)`: journal Execution of the order.
 *
 * and `git.*` Three intentional differences, each of which is a contract rather than neglect:
 *   1. **No zero output is worth**. Execute adapter to no-zero output `status:"failed"` and `error` The absence
 *      (node-execution-adapter-results.ts of statusFromExit/statusFailure), According to this and
 *      spawn failed / The normal path of the door control cycle should not go by the unusual control flow.
 *   2. **cmd The reexamination**. Authorization occurs in the composition period + confirmation; here is the declaredRunCommands of
 *      The error of the link (lowering / the line protocol sends another
 *      string to it), and fail-closed —
 *      The assembly absence and the order are not equally rejected in the assembly.
 *   3. **Overtime without limit**. Lack of province 300s, Screenshots can be arbitrarily enlarged (designed for a really long run test);
 *      cancel It is the final control.
 *
 * stdout/stderr each 256KB, cap+1 The Detection (`maxInlineBytes` by two cap The Great +1, and then the judgment,
 * Overlimited refused without interruption — message the next step is to
 * operate, and grep/diff the same house policy.
 */
async function worldRun(deps: WorldReadDeps, args: unknown[]): Promise<WorldRunResult> {
  const { argv, cmd, timeoutMs } = worldRunArgs(args);

  const declared = deps.declaredRunCommands;
  if (declared === undefined || !declared.has(cmd)) {
    // fail-closed Connection Defense: You can get here cmd It should be collected and confirmed through the compilation period.
    throw new WorkflowError(
      "DriverError",
      `world.run: command '${cmd}' is not in the declared set of commands (a wiring error).`,
    );
  }

  const stdoutCap = WORLD_READ_CAPS.runStdoutMaxBytes;
  const stderrCap = WORLD_READ_CAPS.runStderrMaxBytes;
  const result = await deps.executionPort.run({
    command: { mode: "argv", file: cmd, args: argv },
    cwd: deps.cwd,
    timeoutMs,
    outputLimit: { maxInlineBytes: Math.max(stdoutCap, stderrCap) + 1 },
    sandbox: WORKFLOW_PRIVATE_STATE_GUARD,
  });

  if (result.status === "timed_out") {
    throw new WorkflowError(
      "DriverError",
      `world.run '${cmd}' timed out after ${timeoutMs}ms. Raise opts.timeoutMs or narrow the work.`,
    );
  }
  // completed (exit 0)and failed-none-error (Not zero output**The observation is over**, the value of delivery;
  // The rest ( spawn_error / cancelled / with error of failed, as output_limit)The observation itself is not established.
  const ranToExit =
    result.status === "completed" ||
    (result.status === "failed" &&
      result.error === undefined &&
      typeof result.exitCode === "number");
  if (!ranToExit) {
    const detail = result.error?.message ?? (firstLine(result.stderr.text) || result.status);
    throw new WorkflowError(
      "DriverError",
      `world.run '${cmd}' did not run to completion (${result.status}): ${detail}`,
    );
  }

  if (result.stdout.bytes > stdoutCap || result.stdout.truncated) {
    throw capExceeded(
      `world.run '${cmd}': stdout is ${result.stdout.bytes} bytes, over the ${stdoutCap}-byte cap. ` +
        `Quiet the output (e.g. --quiet), or write a file and files.read a summary.`,
    );
  }
  if (result.stderr.bytes > stderrCap || result.stderr.truncated) {
    throw capExceeded(
      `world.run '${cmd}': stderr is ${result.stderr.bytes} bytes, over the ${stderrCap}-byte cap. ` +
        `Reduce the diagnostics, or write a file and files.read a summary.`,
    );
  }

  return {
    exitCode: result.exitCode ?? 0,
    stdout: result.stdout.text,
    stderr: result.stderr.text,
  };
}

/**
 * To dissolve the relative path given by a script into an absolute path, and**The word law**Determines whether it is still in workspace; cross-border returns
 * `undefined` (wrong words and structured codes to the caller — the
 * world read newspaper `DriverError`, products release
 * `ArtifactPathOutsideWorkspace`).
 *
 * The judgment `relative(cwd, resolved)`: Its output is standardized`..` It may only appear at the beginning, so
 * "not to `..` The beginning and not the absolute path"It is equal to"Still in workspace". The second condition is windows Up is necessary
 * — when the dish `relative` it returns an absolute path instead of a
 * string `..`.
 *
 * **Just do word check, not follow the symbol link**: Workspace inside a soft chain pointing to the outside still passes through this layer. The world reads
 * Accept this known boundary (read byte is the value the script itself sees); the product publishing does not accept it because it puts the byte
 * **Trapped in a permanent store delivered to users**, So that side is on this function again realpath Recurring
 * (see workflow-artifact-publish.ts).
 *
 * **Export is intentional**: The definition of cross-border must be only one achievement. two places each write once, will be one day two places to the same
 * The routes give different answers, and one of them is the security boundaries.
 */
export function resolveWithinWorkspace(cwd: string, arg: string): string | undefined {
  const resolved = resolvePath(cwd, arg);
  const rel = relativePath(cwd, resolved);
  const escapes = rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../");
  return escapes || isAbsolutePath(rel) ? undefined : resolved;
}

/** {@link resolveWithinWorkspace} The World Reading Packaging: Beyond the Boundaries Is Structured `DriverError`(The script can `catch`). */
function assertWithinWorkspace(op: string, cwd: string, arg: string): string {
  const resolved = resolveWithinWorkspace(cwd, arg);
  if (resolved === undefined) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: path '${arg}' is outside the workspace; pass a path inside it.`,
    );
  }
  return resolved;
}

/**
 * The port returning route is one**Workspace relative**The Road ( facade The form of the promise). the port may also give the absolute path
 * They have given the relative path, both are connected `/`: This value will enter journal, It will also be included in the model indication,
 * So it should not be transformed with the host platform (the same script in windows and mac You should read the same path).
 *
 * **Export is intentional**(same {@link resolveWithinWorkspace}): in the product record `sourcePath` is the same
 * Value — workspace relative, square — while "the same value" there must
 * be one definition, otherwise both will be later windows the upper cross.
 */
export function toWorkspaceRelative(cwd: string, path: string): string {
  const rel = resolvePath(cwd, path) === path ? relativePath(cwd, path) : path;
  return rel.replace(/\\/g, "/");
}

/** stderr / stdout The first line (for the use of the error message, not reflecting the whole section output). */
function firstLine(text: string): string {
  return text.split("\n", 1)[0]?.trim() ?? "";
}

/**
 * git Text Output (Road List) / status / log)of inline The top. these op no spec level, but one
 * without boundaries buffer not an option — 100 one commit the road list
 * with a work tree 4MB there are several quantity levels.
 * git.diff **No**With this value: it has its own 512KB The limit, and to rely on cap+1 Do the detection.
 */
const GIT_TEXT_OUTPUT_BYTES = 4 * 1024 * 1024;

/** `files.grep` The authority declares that it is FACADE_DTS in `declare interface GrepMatch`. */
interface GrepMatch {
  path: string;
  line: number;
  text: string;
}
