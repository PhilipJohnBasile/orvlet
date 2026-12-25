// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Live shipping model-loop episode recorder, FM #79 model-turn guard producer, and FM #81/#82
// visible-only teacher distillation harvester (specs/council-r2-wave-b1-cli-wiring.md, rows #3430, #3431).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import {
  createAgentEpisodeGuard,
  projectVisibleVerifierInput,
  sanitizeVisibleVerifierText,
  type VerifierRawMessage,
} from "@orvlet/shared/agent-harness-guards";
type PhasePolicy = Parameters<typeof createAgentEpisodeGuard>[1][number];
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { parseGitDiffHeaderPaths } from "@orvlet/shared";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";
import type { HarnessToolSurfacePresetId } from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { agentVisiblePytestStdout, benchEpisodeSchema } from "./bench-repo-episode.js";
import type { BenchRepoAttemptRecord } from "./bench-repo-replay-input.js";
import type { auditTeacherPool } from "./bench-repo-teacher-policy.js";

const DEFAULT_EDIT_TOOLS = new Set(["Edit", "Write", "edit_file", "edit_files_batch", "write_file", "apply_patch"]);
const anyObjectSchema = z.record(z.string(), z.unknown());

export interface RuntimeToolCallLike {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface RuntimeToolResultLike {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly success: boolean;
  readonly output?: unknown;
  readonly error?: { readonly message?: string; readonly code?: string } | null;
  readonly metadata?: Record<string, unknown>;
}

export interface RuntimeModelStepBatchLike {
  readonly turnId?: string;
  readonly modelTurn: number;
  readonly toolCalls: readonly RuntimeToolCallLike[];
  readonly results: readonly RuntimeToolResultLike[];
}

export interface LiveBenchAttemptRecorderOptions {
  readonly taskId: string;
  readonly modelId: string;
  readonly servedModel?: string;
  readonly presetId?: HarnessToolSurfacePresetId;
  readonly turnZeroToolsJson: string;
  readonly phases: readonly PhasePolicy[];
  readonly editTools?: readonly string[];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function fingerprintToolCall(name: string, input: unknown): string {
  return createHash("sha256").update(`${name}\0${stableJson(input)}`).digest("hex");
}

function extractExitCode(result: RuntimeToolResultLike | undefined): number | undefined {
  if (!result) return undefined;
  const metaExit = result.metadata?.exitCode;
  if (typeof metaExit === "number" && Number.isInteger(metaExit)) return metaExit;
  if (result.output && typeof result.output === "object" && "exitCode" in result.output) {
    const outExit = (result.output as { exitCode?: unknown }).exitCode;
    if (typeof outExit === "number" && Number.isInteger(outExit)) return outExit;
  }
  return result.success ? 0 : 1;
}

function extractStdout(result: RuntimeToolResultLike | undefined): string | undefined {
  if (!result) return undefined;
  if (typeof result.output === "string") return result.output;
  if (result.output && typeof result.output === "object" && "stdout" in result.output) {
    const stdout = (result.output as { stdout?: unknown }).stdout;
    if (typeof stdout === "string") return stdout;
  }
  return undefined;
}

/**
 * Captures real git diff (with full blob OIDs) and before/after Python file images
 * from a local git repository using hardened read-only Git execution.
 */
export async function captureTeacherPatchEvidence(repoDir: string, baseRef = "HEAD"): Promise<{
  trackedGitDiffPaths: string[];
  teacherPatch: { gitDiff: string; pythonFiles: Array<{ path: string; before: string | null; after: string | null }> };
}> {
  const diffRes = await runHardenedGit(repoDir, ["diff", "--full-index", "--no-ext-diff", baseRef], { trust: "read" });
  const gitDiff = diffRes.stdout;
  const blocks = gitDiff.trim() === "" ? [] : gitDiff.split(/(?=^diff --git )/mu);
  const trackedSet = new Set<string>();
  const pythonFiles: Array<{ path: string; before: string | null; after: string | null }> = [];
  for (const block of blocks) {
    const header = parseGitDiffHeaderPaths(block.split("\n", 1)[0] ?? "");
    if (!header) continue;
    trackedSet.add(header.newPath);
    if (!/\.py$/iu.test(header.newPath)) continue;
    let before: string | null = null;
    try {
      const showRes = await runHardenedGit(repoDir, ["show", `${baseRef}:${header.oldPath}`], { trust: "read" });
      if (showRes.exitCode === 0) before = showRes.stdout;
    } catch {
      before = null;
    }
    let after: string | null = null;
    try {
      after = await readFile(resolve(repoDir, header.newPath), "utf8");
    } catch {
      after = null;
    }
    pythonFiles.push({ path: header.newPath, before, after });
  }
  return { trackedGitDiffPaths: [...trackedSet].sort(), teacherPatch: { gitDiff, pythonFiles } };
}

/**
 * Live producer adapter connecting shipping CLI model-turn batches (`onModelStepToolBatch`)
 * to `createAgentEpisodeGuard(..., "model-turn")` (FM #79) and recording schema-valid
 * `BenchRepoAttemptRecord` episodes for replay and teacher harvesting (FM #81/#82).
 */
export function createLiveBenchAttemptRecorder(options: LiveBenchAttemptRecorderOptions) {
  const editSet = new Set(options.editTools ?? [...DEFAULT_EDIT_TOOLS]);
  const guard = createAgentEpisodeGuard(
    options.turnZeroToolsJson,
    options.phases,
    [...editSet].filter((tool) => options.turnZeroToolsJson.includes(JSON.stringify(tool))),
    "model-turn",
  );
  const turns: z.infer<typeof benchEpisodeSchema> = [];
  const authoritativeTurnIds: string[] = [];
  const toolCalls: Array<{ toolName: string; scope: "main" | "subagent" }> = [];
  let toolFailures = 0;
  let lastBoundTurn = -1;

  const observeModelStepBatch = (batch: RuntimeModelStepBatchLike) => {
    if (!Number.isSafeInteger(batch.modelTurn) || batch.modelTurn <= lastBoundTurn) {
      throw new Error(`Non-monotonic modelTurn ${batch.modelTurn} (last=${lastBoundTurn}).`);
    }
    guard.toolsForTurn(options.turnZeroToolsJson, batch.modelTurn);
    lastBoundTurn = batch.modelTurn;
    if (batch.turnId?.trim()) authoritativeTurnIds.push(batch.turnId.trim());

    const resultById = new Map(batch.results.map((r) => [r.toolCallId, r] as const));
    const observedTools: z.infer<typeof benchEpisodeSchema>[number]["tools"] = [];

    for (const call of batch.toolCalls) {
      const res = resultById.get(call.id);
      const rawArgs = JSON.stringify(
        call.input && typeof call.input === "object" && !Array.isArray(call.input) ? call.input : {},
      );
      const decision = guard.dispatch(call.name, rawArgs, anyObjectSchema, batch.modelTurn);
      toolCalls.push({ toolName: call.name, scope: "main" });

      let outcome: "ok" | "failed" | "refused" | "duplicate" = "ok";
      let appliedEdit = false;
      if (decision.status === "admitted") {
        const succeeded = res?.success ?? false;
        const edited = succeeded && editSet.has(call.name);
        guard.complete(decision.ticket, edited ? "edited" : succeeded ? "success" : "failed");
        if (!succeeded) {
          outcome = "failed";
          toolFailures += 1;
        } else {
          appliedEdit = edited;
        }
      } else {
        outcome = /duplicate|repeat/iu.test(decision.notice) ? "duplicate" : "refused";
        toolFailures += 1;
      }

      const exitCode = extractExitCode(res);
      const rawStdout = extractStdout(res);
      const stdout = rawStdout !== undefined ? sanitizeVisibleVerifierText(rawStdout).text : undefined;
      observedTools.push({
        role: "tool",
        name: call.name,
        callFingerprint: fingerprintToolCall(call.name, call.input),
        visibility: "agent",
        outcome,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(appliedEdit ? { appliedEdit: true } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
      });
    }
    turns.push({ turn: batch.modelTurn, tools: observedTools });
    return guard.state();
  };

  const finalizeAttempt = (summary: {
    readonly inputTokens: number;
    readonly cachedInputTokens?: number;
    readonly outputTokens: number;
    readonly agentWallMs: number;
    readonly verifyLatencyMs: number;
    readonly verifyPassed: boolean;
    readonly verifyExitCode?: number;
    readonly trackedGitDiffPaths?: string[];
    readonly teacherPatch?: BenchRepoAttemptRecord["teacherPatch"];
  }): BenchRepoAttemptRecord => ({
    taskId: options.taskId,
    modelId: options.modelId,
    ...(options.servedModel ? { servedModel: options.servedModel } : {}),
    ...(options.presetId ? { presetId: options.presetId } : {}),
    turns: turns.length,
    inputTokens: summary.inputTokens,
    ...(summary.cachedInputTokens !== undefined ? { cachedInputTokens: summary.cachedInputTokens } : {}),
    outputTokens: summary.outputTokens,
    toolFailures,
    agentWallMs: summary.agentWallMs,
    verifyLatencyMs: summary.verifyLatencyMs,
    patchApplied: true,
    verifyPassed: summary.verifyPassed,
    verifyExitCode: summary.verifyExitCode ?? (summary.verifyPassed ? 0 : 1),
    toolCalls,
    ...(summary.trackedGitDiffPaths ? { trackedGitDiffPaths: summary.trackedGitDiffPaths } : {}),
    ...(summary.teacherPatch ? { teacherPatch: summary.teacherPatch } : {}),
    ...(turns.length > 0 ? { episode: benchEpisodeSchema.parse(turns) } : {}),
  });

  const buildVisibleVerifierInput = (messages: readonly VerifierRawMessage[] = []) =>
    projectVisibleVerifierInput({
      messages,
      toolObservations: turns.flatMap((entry) => entry.tools),
    });

  return {
    guard,
    authoritativeTurnIds,
    observeModelStepBatch,
    buildVisibleVerifierInput,
    finalizeAttempt,
  };
}

export interface HarvestedTeacherTrace {
  readonly modelId: string;
  readonly servedModel: string;
  readonly taskId: string;
  readonly studentLineage: boolean;
  readonly visiblePytestStdout: string[];
  readonly visibleEpisodeTurns: Array<{
    readonly turn: number;
    readonly tools: Array<{
      readonly role: "tool";
      readonly name: string;
      readonly callFingerprint: string;
      readonly outcome: "ok" | "failed" | "refused" | "duplicate";
      readonly exitCode?: number;
      readonly appliedEdit?: boolean;
      readonly stdout?: string;
    }>;
  }>;
  readonly trackedGitDiffPaths: string[];
}

/**
 * Projects admitted teacher attempts into strictly visible-only distillation traces:
 * strips all `visibility !== "agent"` entries and never copies hidden grading sidecars.
 */
export function buildHarvestedTeacherBundle(
  attempts: readonly BenchRepoAttemptRecord[],
  admission: ReturnType<typeof auditTeacherPool>,
  manifestSourceSha256: string,
) {
  const byKey = new Map(attempts.map((a) => [`${a.modelId}\0${a.taskId}`, a] as const));
  const traces: HarvestedTeacherTrace[] = [];
  let secretsRedactedCount = 0;
  const scrubText = (value: string): string => {
    const redacted = redactSecretTextWithCount(value);
    secretsRedactedCount += redacted.redactions;
    return redacted.text;
  };
  if (admission.passed) {
    for (const entry of admission.admitted) {
      const attempt = byKey.get(`${entry.modelId}\0${entry.taskId}`);
      if (!attempt) continue;
      const episode = attempt.episode ? benchEpisodeSchema.parse(attempt.episode) : [];
      traces.push({
        modelId: entry.modelId,
        servedModel: entry.teacherModelId,
        taskId: entry.taskId,
        studentLineage: entry.studentLineage,
        visiblePytestStdout:
          episode.length > 0
            ? agentVisiblePytestStdout(episode).map((text) => scrubText(sanitizeVisibleVerifierText(text).text))
            : [],
        visibleEpisodeTurns: episode.map(({ turn, tools }) => ({
          turn,
          tools: tools
            .filter((tool) => tool.visibility === "agent")
            .map(({ role, name, callFingerprint, outcome, exitCode, appliedEdit, stdout }) => ({
              role,
              name,
              callFingerprint,
              outcome,
              ...(exitCode !== undefined ? { exitCode } : {}),
              ...(appliedEdit ? { appliedEdit: true } : {}),
              ...(stdout !== undefined ? { stdout: scrubText(sanitizeVisibleVerifierText(stdout).text) } : {}),
            })),
        })),
        trackedGitDiffPaths: [...(attempt.trackedGitDiffPaths ?? [])],
      });
    }
  }
  return {
    schemaVersion: 1 as const,
    manifestSourceSha256,
    policySha256: admission.policySha256,
    passed: admission.passed,
    eligibleTraceCount: admission.eligibleTraceCount,
    studentLineageTraceCount: admission.studentLineageTraceCount,
    secretsRedactedCount,
    traces,
  };
}
