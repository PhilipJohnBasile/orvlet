// Validation runs in an isolated, owned copy (specs/security-finding-validation.md,
// "security_validate"): the revision is exported with hardened `git archive` into a private scratch
// folder, optionally patched, and the threat model's commands run there under the command sandbox
// (workspace write for the scratch folder only, no network, the workspace and its Git folders
// protected, a private temporary folder). The scratch folder is always deleted.

import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEnvOverlay, ExecutionRequest, ExecutionResult, ExecutionSandboxEnforcement, TraceContext } from "@orvlet/contracts";
import { hardenedEnvOverlay, prepareHardenedGit } from "@orvlet/shared/node/hardened-git";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { runReadOnlyGit } from "../git-read.js";
import type { ToolExecutionContext } from "../types.js";

const OUTPUT_BYTES = 256 * 1024;
const SETUP_TIMEOUT_MS = 120_000;
export const SANDBOX_DESCRIPTION = "isolated copy; command sandbox workspace-write for the copy only; network off; workspace protected";

export interface CommandOutcome {
  command: string[];
  exitCode: number | null;
  timedOut: boolean;
  output: string;
}

export interface IsolatedRunPlan {
  commit: string;
  /** The workspace's folder inside the repository ("" or ending in "/"). */
  prefix: string;
  patch?: { content: string; reverseCheckOnly: boolean };
  reproduction: { command: string[]; timeoutMs: number };
  regression?: { command: string[]; timeoutMs: number };
}

export interface IsolatedRunResult {
  error?: string;
  patchApplied?: boolean;
  reviewedPatchPresent?: boolean;
  reproduction?: CommandOutcome;
  regression?: CommandOutcome;
  setupOutput: string;
}

/** Every path a unified diff names must be relative and stay inside the repository. */
export function patchPathProblem(patch: string): string | undefined {
  let names = 0;
  for (const line of patch.split(/\r?\n/u)) {
    const header = /^(?:---|\+\+\+) (\S+)/u.exec(line);
    if (!header) continue;
    const name = header[1]!;
    if (name === "/dev/null") continue;
    names += 1;
    const stripped = name.replace(/^[ab]\//u, "");
    if (stripped.startsWith("/") || stripped.split("/").includes("..") || stripped === "") return `The patch names a path outside the repository: ${name}.`;
  }
  return names === 0 ? "The patch is not a unified diff with ---/+++ file headers." : undefined;
}

/** A file a unified diff changes, as `patch -p1` names it inside the copy. */
export interface PatchTarget {
  path: string;
  created: boolean;
  deleted: boolean;
}

function stripFirstComponent(name: string): string {
  const slash = name.indexOf("/");
  return slash >= 0 ? name.slice(slash + 1) : name;
}

/** The files a unified diff changes (only file pairs followed by at least one hunk). */
export function patchTargets(patch: string): PatchTarget[] {
  const targets = new Map<string, PatchTarget>();
  const lines = patch.split(/\r?\n/u);
  for (let index = 0; index + 2 < lines.length; index += 1) {
    const from = /^--- (\S+)/u.exec(lines[index]!);
    const to = from ? /^\+\+\+ (\S+)/u.exec(lines[index + 1]!) : null;
    if (!from || !to || !lines[index + 2]!.startsWith("@@")) continue;
    const created = from[1] === "/dev/null";
    const deleted = to[1] === "/dev/null";
    const path = stripFirstComponent(deleted ? from[1]! : to[1]!);
    if (path) targets.set(path, { path, created, deleted });
  }
  return [...targets.values()];
}

/** Output of `/usr/bin/patch` that means a file was not (fully) written, whatever its exit code. */
const PATCH_FAILURE_OUTPUT = /can't create|can't open|can't rename|can't write|permission denied|operation not permitted|read-only file system|failed--|hunks? (?:#\d+ )?failed|\.rej\b|saving rejects/iu;

type TargetSnapshot = Map<string, string | null>;

async function isSymbolicLinkOnPath(root: string, relativePath: string): Promise<boolean> {
  const parts = relativePath.split("/").filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function fileHash(path: string): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return `not-a-file:${info.mode}`;
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Hashes every file the patch changes before it is applied; refuses a target that is reached
 * through a symbolic link (a write through it would leave the copy, and the sandbox refusing it
 * would leave the patch half applied).
 */
export async function snapshotPatchTargets(copy: string, targets: readonly PatchTarget[]): Promise<{ snapshot: TargetSnapshot } | { error: string }> {
  if (targets.length === 0) return { error: "The patch has no file with a hunk to apply." };
  const snapshot: TargetSnapshot = new Map();
  for (const target of targets) {
    if (await isSymbolicLinkOnPath(copy, target.path)) return { error: `The patch changes ${target.path}, which is reached through a symbolic link in this revision.` };
    snapshot.set(target.path, await fileHash(join(copy, target.path)));
  }
  return { snapshot };
}

/**
 * Why the patch did not fully apply, or undefined. The exit code of `/usr/bin/patch` is not enough:
 * the macOS patch exits 0 after "Can't create" (specs/security-finding-validation.md). Every target
 * must be changed (created or modified to new content, or removed), never a link, with no reject file.
 */
export async function patchApplicationProblem(copy: string, targets: readonly PatchTarget[], before: TargetSnapshot, output: string): Promise<string | undefined> {
  const failed = PATCH_FAILURE_OUTPUT.exec(output);
  if (failed) return `patch reported a failure ("${failed[0]}").`;
  for (const target of targets) {
    const absolute = join(copy, target.path);
    if (await isSymbolicLinkOnPath(copy, target.path)) return `${target.path} is a symbolic link after patching.`;
    if ((await fileHash(`${absolute}.rej`)) !== null) return `patch left a reject file for ${target.path}.`;
    const after = await fileHash(absolute);
    if (target.deleted) {
      if (after !== null) return `${target.path} was not removed.`;
      continue;
    }
    if (after === null || after.startsWith("not-a-file:")) return `${target.path} was not written.`;
    if (after === before.get(target.path)) return `${target.path} is unchanged.`;
  }
  return undefined;
}

function combined(result: ExecutionResult): string {
  return [result.stdout.text, result.stderr.text].filter(Boolean).join("\n");
}

async function protectedGitFolders(context: ToolExecutionContext, toolName: string): Promise<string[]> {
  const result = await runReadOnlyGit(context, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { toolName });
  if (!result.ok) return [];
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

export async function runIsolatedValidation(context: ToolExecutionContext, toolName: string, plan: IsolatedRunPlan): Promise<IsolatedRunResult> {
  const port = context.executionPort;
  if (!port) return { error: "Commands cannot run in this session (no execution port).", setupOutput: "" };
  const state = await port.resolveCommandSandbox?.({
    workspaceRoot: context.workspaceRoot,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  });
  if (!state || state.enforcement === "none") {
    return { error: "A validation run needs the command sandbox, which this system cannot enforce. Nothing ran.", setupOutput: "" };
  }
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-validate-")));
  const setup: string[] = [];
  try {
    const copy = join(scratch, "copy");
    const temporary = join(scratch, "tmp");
    await mkdir(copy, { recursive: true });
    await mkdir(temporary, { recursive: true });
    const realWorkspace = await realpath(context.workspaceRoot);
    const enforcement: ExecutionSandboxEnforcement = {
      mode: "workspace-write",
      network: "off",
      workspaceRoot: scratch,
      protectedRoots: [realWorkspace, ...(await protectedGitFolders(context, toolName))],
      privateTemporaryRoot: temporary,
    };
    const run = async (file: string, args: readonly string[], cwd: string, timeoutMs: number, env?: ExecutionEnvOverlay): Promise<ExecutionResult> => {
      const request: ExecutionRequest = {
        command: { mode: "argv", file, args: [...args] },
        cwd,
        timeoutMs,
        ...(env ? { env } : {}),
        outputLimit: { maxInlineBytes: OUTPUT_BYTES, maxBufferBytes: OUTPUT_BYTES, persistOutput: "none" },
        sandbox: { enabled: true, enforcement },
        trace: {
          traceId: context.traceId,
          spanId: context.spanId,
          sessionId: context.sessionId,
          attributes: { toolCallId: context.toolCallId, toolName },
        } as unknown as TraceContext,
      };
      return port.run(request, { signal: context.abortSignal });
    };

    // 1. Export the revision (no .git, no link back to the workspace) and unpack it.
    const archive = join(scratch, "revision.tar");
    const git = await prepareHardenedGit(context.workspaceRoot, ["archive", "--format=tar", `--output=${archive}`, plan.commit], { trust: "read" });
    await git.verify();
    const exported = await run(git.file, git.args, context.workspaceRoot, SETUP_TIMEOUT_MS, hardenedEnvOverlay(git));
    if (exported.exitCode !== 0) {
      return { error: `The revision could not be exported: ${combined(exported).trim().slice(0, 500) || exported.status}.`, setupOutput: combined(exported) };
    }
    const unpacked = await run("/usr/bin/tar", ["-xf", archive, "-C", copy], scratch, SETUP_TIMEOUT_MS);
    if (unpacked.exitCode !== 0) return { error: `The export could not be unpacked: ${combined(unpacked).trim().slice(0, 500)}.`, setupOutput: combined(unpacked) };
    await rm(archive, { force: true });

    // 2. Apply the proposed patch, or only check whether the reviewed patch is present.
    const result: IsolatedRunResult = { setupOutput: "" };
    if (plan.patch) {
      const patchFile = join(scratch, "proposed.patch");
      await writeFile(patchFile, plan.patch.content);
      if (plan.patch.reverseCheckOnly) {
        const check = await run("/usr/bin/patch", ["-p1", "-R", "--dry-run", "--batch", "-d", copy, "-i", patchFile], scratch, SETUP_TIMEOUT_MS);
        const checkOutput = combined(check);
        result.reviewedPatchPresent = check.exitCode === 0 && !PATCH_FAILURE_OUTPUT.test(checkOutput);
        setup.push(checkOutput);
      } else {
        const targets = patchTargets(plan.patch.content);
        const snapshot = await snapshotPatchTargets(copy, targets);
        if ("error" in snapshot) {
          return { ...result, patchApplied: false, error: `${snapshot.error} The patch was not applied; nothing else ran.`, setupOutput: setup.join("\n") };
        }
        const applied = await run("/usr/bin/patch", ["-p1", "--forward", "--batch", "-d", copy, "-i", patchFile], scratch, SETUP_TIMEOUT_MS);
        const appliedOutput = combined(applied);
        setup.push(appliedOutput);
        // The exit code alone is not trusted: every changed file is checked afterwards.
        const problem = applied.exitCode === 0 ? await patchApplicationProblem(copy, targets, snapshot.snapshot, appliedOutput) : "patch exited with an error.";
        result.patchApplied = problem === undefined;
        if (problem) {
          return { ...result, error: `The patch did not fully apply to this revision (${problem}); nothing else ran.`, setupOutput: setup.join("\n") };
        }
      }
    }

    // 3. The threat model's reproduction, then its regression check.
    const cwd = plan.prefix ? join(copy, plan.prefix) : copy;
    const outcome = async (command: string[], timeoutMs: number): Promise<CommandOutcome> => {
      const executed = await run(command[0]!, command.slice(1), cwd, timeoutMs);
      return {
        command,
        exitCode: executed.status === "spawn_error" ? null : (executed.exitCode ?? null),
        timedOut: executed.status === "timed_out" || executed.timedOut,
        output: executed.status === "spawn_error" ? `The program could not start: ${executed.error?.message ?? command[0]}` : combined(executed),
      };
    };
    result.reproduction = await outcome(plan.reproduction.command, plan.reproduction.timeoutMs);
    if (plan.regression && !context.abortSignal.aborted) result.regression = await outcome(plan.regression.command, plan.regression.timeoutMs);
    result.setupOutput = setup.join("\n");
    return result;
  } catch (error) {
    return { error: `The validation run failed: ${error instanceof Error ? error.message : String(error)}`, setupOutput: setup.join("\n") };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function outputTail(text: string, chars: number): string {
  const redacted = redactSecretText(text);
  return redacted.length > chars ? redacted.slice(redacted.length - chars) : redacted;
}
