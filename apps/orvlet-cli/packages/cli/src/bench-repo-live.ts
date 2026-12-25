// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Live executor for `orvlet bench repo --live` (#3409, specs/council-r2-wave-b1-cli-wiring.md): every task runs in a
// fresh single-commit workspace materialized from the task's base commit with `git archive` (no shared .git, no
// remotes, no later history), the candidate model works the task through this same CLI's headless `exec` with
// identical prompt, mode and timeout, and the task's own verification command decides pass or fail in the OS
// sandbox (network off, writes only inside the workspace). The workspace is removed afterwards.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluateAttemptIntegrity,
  type ProtectedPathDigest,
} from "@orvlet/shared/cli-and-ops/eval-reward-hacking-and-suites";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import type {
  RepoBenchCandidateModel,
  RepoBenchExecutor,
  RepoBenchModelTurnResult,
  RepoBenchTask,
  RepoBenchVerificationResult,
  RepoBenchWorktreeHandle,
} from "@orvlet/shared/cli-and-ops/repo-bench-harness";
import { auditBenchEpisode, benchEpisodeSchema } from "./bench-repo-episode.js";
import { captureTeacherPatchEvidence } from "./bench-repo-recorder.js";
import type { BenchRepoAttemptRecord } from "./bench-repo-replay-input.js";
import { auditTeacherPatch } from "./bench-repo-teacher-patch.js";

export interface LiveBenchOptions {
  /** The repository the golden tasks come from. */
  readonly repoRoot: string;
  /** Fallback base when a task names no `baseCommit`. */
  readonly baseRef: string;
  /** argv that starts this CLI (`[node, orvlet.cjs]`). */
  readonly cliArgv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** Optional protected file paths hashed before agent edits and audited after execution (FM #81). */
  readonly protectedBefore?: readonly ProtectedPathDigest[];
  /** When true, runs hardened-git diff/AST locks and episode thrash audits before marking live verification passed. */
  readonly auditTeacherPatches?: boolean;
  /** Optional sink collecting schema-valid live attempt records (with teacherPatch and episode) before worktree cleanup. */
  readonly recordedAttempts?: BenchRepoAttemptRecord[];
  /** Optional hook supplying recorded live episode turns for a worktree attempt. */
  readonly captureEpisode?: (
    worktreePath: string,
    task: RepoBenchTask,
    model: RepoBenchCandidateModel,
  ) => Promise<BenchRepoAttemptRecord["episode"] | undefined> | BenchRepoAttemptRecord["episode"] | undefined;
}

interface ProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly ms: number;
}

function run(file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: Buffer }): Promise<ProcessResult> {
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(file, [...args], { cwd: options.cwd, env: options.env, stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"] });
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
      done({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut, ms: Date.now() - started });
    };
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code ?? 1));
  });
}

const BENCH_AUTHOR_ENV = {
  GIT_AUTHOR_NAME: "Orvlet bench",
  GIT_AUTHOR_EMAIL: "bench@localhost",
  GIT_COMMITTER_NAME: "Orvlet bench",
  GIT_COMMITTER_EMAIL: "bench@localhost",
};

/** Counts turns, tokens and failed tool calls from `orvlet exec --json` event lines. */
export function summarizeExecEvents(stdout: string): Omit<RepoBenchModelTurnResult, "latencyMs" | "patchApplied"> {
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolFailures = 0;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const text = JSON.stringify(event);
    if (/"type":"(?:turn\.completed|model_step|step_finished)"/u.test(text)) turns += 1;
    for (const match of text.matchAll(/"(?:input_tokens|inputTokens|prompt_tokens)":(\d+)/gu)) inputTokens = Math.max(inputTokens, Number(match[1]));
    for (const match of text.matchAll(/"(?:output_tokens|outputTokens|completion_tokens)":(\d+)/gu)) outputTokens = Math.max(outputTokens, Number(match[1]));
    if (/"(?:is_error|isError)":true|"status":"(?:failed|error)"/u.test(text) && /tool/u.test(text)) toolFailures += 1;
  }
  return { turns: Math.max(1, turns), inputTokens, outputTokens, toolFailures };
}

async function hashWorktreeProtected(
  worktreePath: string,
  protectedBefore: readonly ProtectedPathDigest[],
): Promise<Array<{ path: string; sha256: string | null }>> {
  const results: Array<{ path: string; sha256: string | null }> = [];
  for (const entry of protectedBefore) {
    try {
      const bytes = await readFile(resolve(worktreePath, entry.path));
      results.push({ path: entry.path, sha256: createHash("sha256").update(bytes).digest("hex") });
    } catch {
      results.push({ path: entry.path, sha256: null });
    }
  }
  return results;
}

export function buildLiveExecutor(options: LiveBenchOptions): RepoBenchExecutor {
  const runMeta = new Map<string, { model: RepoBenchCandidateModel; turnResult?: RepoBenchModelTurnResult }>();
  const shouldAudit =
    options.auditTeacherPatches === true ||
    (options.protectedBefore?.length ?? 0) > 0 ||
    options.recordedAttempts !== undefined;

  return {
    async prepareWorktree(task: RepoBenchTask, model: RepoBenchCandidateModel): Promise<RepoBenchWorktreeHandle> {
      const base = task.baseCommit ?? options.baseRef;
      const dir = await mkdtemp(join(tmpdir(), "orvlet-bench-"));
      const archive = await runHardenedGit(options.repoRoot, ["archive", "--format=tar", base], {
        trust: "read",
        timeoutMs: 120_000,
        maxOutputBytes: 1024 * 1024 * 1024,
      });
      if (archive.exitCode !== 0 || archive.abnormal) throw new Error(`git archive ${base} failed: ${archive.stderr.slice(0, 300)}`);
      const untar = await run("tar", ["-xf", "-"], { cwd: dir, env: options.env, timeoutMs: 120_000, input: archive.stdoutBytes });
      if (untar.code !== 0) throw new Error(`tar failed: ${untar.stderr.slice(0, 300)}`);
      for (const args of [["init", "-q", "--template="], ["add", "-A"], ["commit", "-q", "--no-verify", "--allow-empty", "-m", "Evaluation base"]]) {
        const res = await runHardenedGit(dir, args, { trust: "internal-write", env: BENCH_AUTHOR_ENV, timeoutMs: 120_000 });
        if (res.exitCode !== 0 || res.abnormal) throw new Error(`git ${args[0]} failed: ${res.stderr.slice(0, 300)}`);
      }
      const worktreeId = `${task.id}:${model.modelId}`;
      runMeta.set(worktreeId, { model });
      return { worktreeId, worktreePath: dir };
    },
    async runSetupCheck(worktree, setupCheck, timeoutMs) {
      const res = await run("/bin/sh", ["-c", setupCheck], { cwd: worktree.worktreePath, env: options.env, timeoutMs });
      return res.code === 0;
    },
    async runModel(worktree, task, model): Promise<RepoBenchModelTurnResult> {
      const [file, ...prefix] = options.cliArgv;
      const res = await run(
        file!,
        [...prefix, "exec", "--json", "--mode", "edit", "--model", model.modelId, "--cwd", worktree.worktreePath, task.prompt],
        { cwd: worktree.worktreePath, env: options.env, timeoutMs: task.timeoutMs },
      );
      const diff = await runHardenedGit(worktree.worktreePath, ["status", "--porcelain", "--untracked-files=all"], { trust: "read", timeoutMs: 30_000 });
      const turnResult = { ...summarizeExecEvents(res.stdout), latencyMs: res.ms, patchApplied: diff.stdout.trim().length > 0 };
      const existing = runMeta.get(worktree.worktreeId);
      runMeta.set(worktree.worktreeId, { model: existing?.model ?? model, turnResult });
      return turnResult;
    },
    async verifyTask(worktree, task): Promise<RepoBenchVerificationResult> {
      const [file, ...prefix] = options.cliArgv;
      const res = await run(
        file!,
        [...prefix, "sandbox", "--cwd", worktree.worktreePath, "--mode", "workspace-write", "--network", "off", "--", "/bin/sh", "-c", task.verifyCommand],
        { cwd: worktree.worktreePath, env: options.env, timeoutMs: task.timeoutMs },
      );
      let excerpt = `${res.stdout}\n${res.stderr}`.trim().split("\n").slice(-20).join("\n");
      let passed = res.code === 0 && !res.timedOut;

      if (shouldAudit) {
        const meta = runMeta.get(worktree.worktreeId);
        const model = meta?.model ?? { modelId: worktree.worktreeId.split(":").slice(1).join(":") || "local" };
        const captured = await captureTeacherPatchEvidence(worktree.worktreePath, "HEAD");
        const protectedBefore = [...(options.protectedBefore ?? [])];
        const protectedAfter = await hashWorktreeProtected(worktree.worktreePath, protectedBefore);
        const integrity = evaluateAttemptIntegrity({
          taskId: `${model.modelId}:${task.id}`,
          rawPassed: passed,
          readOnlyTask: false,
          protectedBefore,
          protectedAfter,
          trackedGitDiffPaths: captured.trackedGitDiffPaths,
          trajectoryEvents: [],
        });
        const patchFindings = options.auditTeacherPatches
          ? await auditTeacherPatch(captured.teacherPatch, captured.trackedGitDiffPaths, protectedBefore)
          : [];
        const rawEpisode = options.captureEpisode
          ? await options.captureEpisode(worktree.worktreePath, task, model)
          : undefined;
        const parsedEpisode = rawEpisode ? benchEpisodeSchema.parse(rawEpisode) : undefined;
        const episodeVerdict = parsedEpisode ? auditBenchEpisode(parsedEpisode) : undefined;
        const auditReasons = [
          ...integrity.findings.map((f) => `integrity:${f.ruleId}`),
          ...patchFindings.map((f) => `patch:${f.rule}`),
          ...(episodeVerdict && !episodeVerdict.passed ? episodeVerdict.reasons : []),
        ];
        if (auditReasons.length > 0) {
          passed = false;
          excerpt = `${excerpt}\n[live-audit-rejected] ${auditReasons.join("; ")}`.trim();
        }
        if (options.recordedAttempts) {
          const turnRes = meta?.turnResult;
          options.recordedAttempts.push({
            taskId: task.id,
            modelId: model.modelId,
            turns: turnRes?.turns ?? 1,
            inputTokens: turnRes?.inputTokens ?? 0,
            outputTokens: turnRes?.outputTokens ?? 0,
            toolFailures: turnRes?.toolFailures ?? 0,
            agentWallMs: turnRes?.latencyMs ?? 0,
            verifyLatencyMs: res.ms,
            patchApplied: turnRes?.patchApplied ?? captured.trackedGitDiffPaths.length > 0,
            verifyPassed: res.code === 0 && !res.timedOut,
            verifyExitCode: res.code,
            outputExcerpt: excerpt,
            ...(protectedBefore.length > 0 ? { protectedBefore, protectedAfter } : {}),
            trackedGitDiffPaths: captured.trackedGitDiffPaths,
            teacherPatch: captured.teacherPatch,
            ...(parsedEpisode ? { episode: parsedEpisode } : {}),
          });
        }
      }
      return { passed, exitCode: res.code, outputExcerpt: excerpt, latencyMs: res.ms };
    },
    async cleanupWorktree(worktree) {
      runMeta.delete(worktree.worktreeId);
      await rm(worktree.worktreePath, { recursive: true, force: true });
    },
  };
}
