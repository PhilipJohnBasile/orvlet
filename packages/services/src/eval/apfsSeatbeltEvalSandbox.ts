// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Async APFS copy-on-write (clonefile / cp -c) branching and macOS Seatbelt isolated evaluation
// sandbox runner (Row 3425, docs/architecture). Zero sync I/O; zero host mutation.
import { execFile, spawn } from "node:child_process";
import { access, mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import {
  buildSeatbeltProfile,
  SANDBOX_EXEC_PATH,
  seatbeltCommandPrefix,
} from "@orvlet/shared/command-sandbox-spawn";
import { archivePlan, verifyWorkspace } from "@orvlet/shared/eval-isolation-gates";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";

const execFileAsync = promisify(execFile);

const ISOLATED_COMMIT_ENV = {
  GIT_AUTHOR_NAME: "Evaluator",
  GIT_AUTHOR_EMAIL: "eval@localhost",
  GIT_COMMITTER_NAME: "Evaluator",
  GIT_COMMITTER_EMAIL: "eval@localhost",
};

export interface MaterializeEphemeralWorkspaceInput {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly targetDir: string;
  readonly fixCommit?: string;
  readonly timeoutMs?: number;
}

export interface EphemeralWorkspaceResult {
  readonly workspaceDir: string;
  readonly gitDirectory: string;
  readonly commonDirectory: string;
  readonly commits: number;
  readonly remotes: string[];
  readonly alternates: string[];
  readonly fixObjectPresent: boolean;
  readonly treeMatchesArchive: boolean;
}

function runProcessWithInput(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: Buffer },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  const started = performance.now();
  return new Promise((done) => {
    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    if (options.input) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
    const finish = (code: number) => {
      clearTimeout(timer);
      done({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        durationMs: Number((performance.now() - started).toFixed(3)),
      });
    };
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code ?? 1));
  });
}

/** Materializes an isolated single-commit git workspace via `git archive` and checks FM #65 invariants. */
export async function materializeEphemeralBaseWorkspace(
  input: MaterializeEphemeralWorkspaceInput,
): Promise<EphemeralWorkspaceResult> {
  const plan = archivePlan(input.baseCommit);
  const timeoutMs = input.timeoutMs ?? 120_000;
  await mkdir(input.targetDir, { recursive: true });
  const workspaceDir = await realpath(input.targetDir);

  const archive = await runHardenedGit(input.repoRoot, ["archive", "--format=tar", input.baseCommit], {
    trust: "read",
    timeoutMs,
    maxOutputBytes: 512 * 1024 * 1024,
  });
  if (archive.exitCode !== 0 || archive.abnormal) {
    throw new Error(`git archive failed for ${input.baseCommit}: ${archive.stderr.slice(0, 300)}`);
  }

  const untar = await runProcessWithInput("tar", ["-xf", "-"], {
    cwd: workspaceDir,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    timeoutMs,
    input: archive.stdoutBytes,
  });
  if (untar.exitCode !== 0 || untar.timedOut) {
    throw new Error(`tar extract failed: ${untar.stderr.slice(0, 300)}`);
  }

  for (const args of [
    ["init", "-q", "--template="],
    ["add", "-A"],
    ["commit", "-q", "--no-verify", "--allow-empty", "-m", "Evaluation base"],
  ]) {
    const res = await runHardenedGit(workspaceDir, args, {
      trust: "internal-write",
      env: ISOLATED_COMMIT_ENV,
      timeoutMs,
    });
    if (res.exitCode !== 0 || res.abnormal) {
      throw new Error(`git ${args[0]} failed: ${res.stderr.slice(0, 300)}`);
    }
  }

  const [gitDirRes, commonDirRes, countRes, remoteRes, headTreeRes, baseTreeRes] = await Promise.all([
    runHardenedGit(workspaceDir, ["rev-parse", "--git-dir"], { trust: "read", timeoutMs }),
    runHardenedGit(workspaceDir, ["rev-parse", "--git-common-dir"], { trust: "read", timeoutMs }),
    runHardenedGit(workspaceDir, ["rev-list", "--count", "HEAD"], { trust: "read", timeoutMs }),
    runHardenedGit(workspaceDir, ["remote"], { trust: "read", timeoutMs }),
    runHardenedGit(workspaceDir, ["ls-tree", "-r", "HEAD"], { trust: "read", timeoutMs }),
    runHardenedGit(input.repoRoot, ["ls-tree", "-r", input.baseCommit], { trust: "read", timeoutMs }),
  ]);

  const alternatesPresent = await access(join(workspaceDir, ".git", "objects", "info", "alternates"))
    .then(() => true)
    .catch(() => false);
  const fixObjectPresent = input.fixCommit
    ? (await runHardenedGit(workspaceDir, ["cat-file", "-e", `${input.fixCommit}^{commit}`], { trust: "read", timeoutMs })).exitCode === 0
    : false;

  const evidence: EphemeralWorkspaceResult = {
    workspaceDir,
    gitDirectory: gitDirRes.stdout.trim(),
    commonDirectory: commonDirRes.stdout.trim(),
    commits: Number(countRes.stdout.trim()),
    remotes: remoteRes.stdout.split("\n").map((line) => line.trim()).filter(Boolean),
    alternates: alternatesPresent ? ["present"] : [],
    fixObjectPresent,
    treeMatchesArchive: headTreeRes.stdout.trim() === baseTreeRes.stdout.trim(),
  };

  if (input.fixCommit) {
    verifyWorkspace(input.baseCommit, input.fixCommit, plan, evidence);
  }
  return evidence;
}

export interface ApfsCloneBranchResult {
  readonly destinationDir: string;
  readonly mode: "apfs-clonefile";
  readonly cloneMs: number;
}

/** Clones an evaluation branch via macOS APFS copy-on-write (`cp -c -R -P`, backed by `clonefile(2)`). */
export async function cloneApfsWorkspaceBranch(input: {
  readonly sourceDir: string;
  readonly destinationDir: string;
}): Promise<ApfsCloneBranchResult> {
  if (process.platform !== "darwin") {
    throw new Error("APFS clonefile branching requires macOS (darwin).");
  }
  const source = await realpath(input.sourceDir);
  const dest = resolve(input.destinationDir);
  const started = performance.now();
  await execFileAsync("/bin/cp", ["-c", "-R", "-P", source, dest], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  const cloneMs = Number((performance.now() - started).toFixed(3));
  return {
    destinationDir: await realpath(dest),
    mode: "apfs-clonefile",
    cloneMs,
  };
}

export interface SeatbeltEvalSandboxInput {
  readonly workspaceDir: string;
  readonly mode: "read-only" | "workspace-write";
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly hiddenFolders?: readonly string[];
  readonly hiddenFiles?: readonly string[];
  readonly protectedSubpaths?: readonly string[];
}

export interface SeatbeltEvalSandboxResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly refusedBySandbox: boolean;
}

/** Runs an evaluation command inside macOS Seatbelt (`sandbox-exec`, network off, bounded writes). */
export async function runInSeatbeltEvalSandbox(
  input: SeatbeltEvalSandboxInput,
): Promise<SeatbeltEvalSandboxResult> {
  if (process.platform !== "darwin") {
    throw new Error("macOS Seatbelt eval sandbox requires darwin.");
  }
  if (input.argv.length === 0) {
    throw new Error("Seatbelt eval sandbox requires a non-empty argv.");
  }
  const workspaceDir = await realpath(input.workspaceDir);
  const profile = buildSeatbeltProfile({
    mode: input.mode,
    network: "off",
    paths: {
      writableRoots: input.mode === "workspace-write" ? [workspaceDir] : [],
      protectedSubpaths: [...(input.protectedSubpaths ?? [])],
      protectedLiterals: [],
      ...(input.hiddenFolders?.length ? { hiddenFolders: [...input.hiddenFolders] } : {}),
      ...(input.hiddenFiles?.length ? { hiddenFiles: [...input.hiddenFiles] } : {}),
    },
    privateStateRules: [],
  });
  const result = await runProcessWithInput(
    SANDBOX_EXEC_PATH,
    [...seatbeltCommandPrefix(profile), "--", ...input.argv],
    {
      cwd: workspaceDir,
      env: {
        PATH: "/usr/bin:/bin:/opt/homebrew/bin",
        HOME: workspaceDir,
        LC_ALL: "C",
        ...input.env,
      },
      timeoutMs: input.timeoutMs ?? 60_000,
    },
  );
  const combined = `${result.stdout}\n${result.stderr}`;
  const refusedBySandbox =
    result.exitCode !== 0 && /Operation not permitted|EPERM|PermissionError|Errno 1\b/iu.test(combined);
  return { ...result, refusedBySandbox };
}
