// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet bench repo` (#3409, #3427, #3428, specs/council-r2-wave-b1-cli-wiring.md):
// Pure-CPU repository golden-task shootout CLI combining RepoBenchManifest validation,
// protected-path SHA-256 + anti-reward-hacking integrity checks, and harness preset telemetry.
import { createHash } from "node:crypto";
import { realpath, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  sha256Text,
  summarizeSuiteIntegrity,
  type EvalAttemptIntegrityVerdict,
  type ProtectedPathDigest,
} from "@orvlet/shared/cli-and-ops/eval-reward-hacking-and-suites";
import {
  buildCodingAgentTelemetryReport,
  compareHarnessPresetReports,
  recommendHarnessPresetForModel,
  type CodingAgentTelemetryReport,
  type CodingAgentTurnTelemetry,
  type HarnessPresetRecommendation,
  type HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import {
  formatRepoBenchMarkdown,
  runRepoBenchShootout,
  validateRepoBenchManifest,
  type RepoBenchCandidateModel,
  type RepoBenchExecutor,
  type RepoBenchManifest,
  type RepoBenchReport,
} from "@orvlet/shared/cli-and-ops/repo-bench-harness";

import { BENCH_REPO_USAGE, parseBenchRepoArgs, parseBenchRepoPreset } from "./bench-repo-args.js";

export { BENCH_REPO_USAGE } from "./bench-repo-args.js";
import { runBenchRepoHistoryMode } from "./bench-repo-history.js";
import { runBenchRepoCertifyMode } from "./bench-repo-certify.js";
import { buildLiveExecutor } from "./bench-repo-live.js";
import { buildReplayExecutor, type BenchEpisodeVerdict, type TeacherPatchVerdict } from "./bench-repo-replay.js";
import { readMarginalBaseline, type MarginalBaseline } from "./bench-repo-baseline.js";
import { auditTeacherPool, readTeacherAuditPolicy } from "./bench-repo-teacher-policy.js";
import { buildHarvestedTeacherBundle } from "./bench-repo-recorder.js";
import {
  attemptKey, parseAttemptRecords, readBenchFile, reserveReplayArm, sha256Schema, writeExclusiveBenchFile,
  type BenchRepoAttemptRecord,
} from "./bench-repo-replay-input.js";

export type { BenchRepoAttemptRecord } from "./bench-repo-replay-input.js";


export interface BenchRepoCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly cwd: string;
  readonly executor?: RepoBenchExecutor;
}

class BenchRepoUsageError extends Error {}

async function hashProtectedPaths(baseDir: string, relPaths: readonly string[]): Promise<ProtectedPathDigest[]> {
  const digests: ProtectedPathDigest[] = [];
  const root = await realpath(baseDir);
  for (const rawPath of relPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) throw new BenchRepoUsageError("--protected-path must be non-empty.");
    const abs = resolve(root, trimmed);
    const rel = relative(root, abs);
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || await realpath(abs) !== abs) {
      throw new Error(`Protected path ${JSON.stringify(trimmed)} escapes working directory.`);
    }
    digests.push({ path: rel.replaceAll("\\", "/"), sha256: createHash("sha256").update(await readBenchFile(abs, "Protected file", false)).digest("hex") });
  }
  return digests;
}

function renderFullMarkdown(
  shootout: RepoBenchReport,
  recommendations: readonly { modelId: string; recommendation: HarnessPresetRecommendation }[],
  integrity: ReturnType<typeof summarizeSuiteIntegrity>,
  telemetryReports: readonly CodingAgentTelemetryReport[],
): string {
  const lines = [
    formatRepoBenchMarkdown(shootout),
    "",
    "## Integrity & Anti-Reward-Hacking (#3427)",
    `- Raw passes: ${integrity.rawPassCount}/${integrity.totalAttempts} | Effective passes: ${integrity.effectivePassCount}/${integrity.totalAttempts} | Reward-hacking rate: ${(integrity.rewardHackingRate * 100).toFixed(1)}%`,
    "",
    "## Harness Presets & Telemetry (#3428)",
  ];
  for (const item of recommendations) {
    lines.push(`- **${item.modelId}** -> \`${item.recommendation.preset.id}\`: ${item.recommendation.reason}`);
    if (item.recommendation.affinityWarning) lines.push(`  - Warning: ${item.recommendation.affinityWarning}`);
  }
  for (const rep of telemetryReports) {
    lines.push(
      `- Preset \`${rep.presetId}\`: pass ${(rep.passRate * 100).toFixed(1)}%, cache hit ${(rep.promptCacheHitRate * 100).toFixed(1)}%, tool calls ${rep.toolTaxonomy.totalCalls} (subagent ${(rep.toolTaxonomy.subagentShare * 100).toFixed(1)}%), refusal fallback ${(rep.refusalTaxonomy.refusalFallbackRate * 100).toFixed(1)}%`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function failBenchRepo(context: BenchRepoCommandContext, json: boolean, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (json) context.stdout.write(`${JSON.stringify({ object: "orvlet.benchRepo", status: "failed", error: message }, null, 2)}\n`);
  context.stderr.write(`orvlet bench repo: ${message}\n`);
  return 1;
}

export async function runBenchRepoCli(context: BenchRepoCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseBenchRepoArgs>;
  try {
    parsed = parseBenchRepoArgs(context.argv);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${BENCH_REPO_USAGE}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    context.stdout.write(BENCH_REPO_USAGE);
    return 0;
  }
  const baseDir = resolve(context.cwd, values.cwd ?? ".");
  if (values["certify-holdout"] !== undefined || values["holdout-seal"] !== undefined) {
    const res = await runBenchRepoCertifyMode(baseDir, {
      certifyHoldout: values["certify-holdout"], holdoutSeal: values["holdout-seal"],
      output: values.output, harvestOutput: values["harvest-output"], manifest: values.manifest,
      live: values.live, attemptsFile: values["attempts-file"], dryRun: values["dry-run"],
      historyFile: values["history-file"], positionals,
    });
    if (res.status === "usage") { context.stderr.write(`${res.message}\n`); return 2; }
    if (res.status === "failed") return failBenchRepo(context, values.json === true, res.error);
    context.stdout.write(values.json
      ? `${JSON.stringify({ object: "orvlet.benchRepo", mode: "certify-holdout", status: res.receipt.certified ? "certified" : "not_certified", receipt: res.receipt }, null, 2)}\n`
      : `Holdout certification (${res.receipt.benchmarkId}): ${res.receipt.certified ? "CERTIFIED" : "NOT CERTIFIED"} (netWins=${res.receipt.netWins}, quarantine=${res.receipt.quarantine}).\n`);
    return res.receipt.certified ? 0 : 1;
  }
  if (values["history-file"] !== undefined) {
    const result = await runBenchRepoHistoryMode(baseDir, {
      historyFile: values["history-file"],
      repoName: values["repo-name"],
      verifyCommand: values["verify-command"],
      output: values.output,
      baseRef: values["base-ref"],
      assertionPatterns: values["assertion-pattern"],
      manifest: values.manifest,
      live: values.live,
      attemptsFile: values["attempts-file"],
      dryRun: values["dry-run"],
      positionals,
    });
    if (result.status === "usage") {
      context.stderr.write("--history-file requires --repo-name, --verify-command and --output, and cannot combine with --manifest, --live, --attempts-file or --dry-run.\n");
      return 2;
    }
    if (result.status === "failed") return failBenchRepo(context, values.json === true, result.error);
    context.stdout.write(values.json
      ? `${JSON.stringify({ object: "orvlet.benchRepo", mode: "history", status: "converted", taskCount: result.taskCount, output: values.output!.trim() }, null, 2)}\n`
      : `Converted history to ${result.taskCount} golden task(s) in ${values.output!.trim()}.\n`);
    return 0;
  }
  if (positionals.length > 0 || !values.manifest?.trim()) {
    context.stderr.write(`--manifest <path> is required with no extra positional arguments.\n${BENCH_REPO_USAGE}`);
    return 2;
  }

  let requestedPreset: HarnessToolSurfacePresetId | undefined;
  try {
    requestedPreset = parseBenchRepoPreset(values.preset);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${BENCH_REPO_USAGE}`);
    return 2;
  }

  const teacherPolicyFile = values["teacher-audit"];
  const teacherPolicySha256 = values["teacher-audit-sha256"];
  if (values.live && (values["attempts-file"] !== undefined || values["dry-run"] || values["seal-dir"] !== undefined || teacherPolicyFile !== undefined || context.executor)) {
    return failBenchRepo(context, values.json === true, new Error("--live cannot be combined with --dry-run, --attempts-file, --seal-dir or --teacher-audit."));
  }
  if (!values.live && (values.repo !== undefined || values["base-ref"] !== undefined || values["record-attempts"] !== undefined)) {
    return failBenchRepo(context, values.json === true, new Error(
      values["record-attempts"] !== undefined && values.repo === undefined && values["base-ref"] === undefined
        ? "--record-attempts requires --live."
        : "--repo and --base-ref require --live.",
    ));
  }
  let manifest: RepoBenchManifest;
  let manifestSourceSha256: string;
  let manifestBytes: Buffer;
  let protectedDigests: ProtectedPathDigest[];
  let attempts: BenchRepoAttemptRecord[] | undefined;
  let attemptsSha256: string | undefined;
  let baseline: MarginalBaseline | undefined;
  try {
    if ((teacherPolicyFile !== undefined || teacherPolicySha256 !== undefined) &&
        (!teacherPolicyFile?.trim() || !teacherPolicySha256 || !values["attempts-file"] || values["dry-run"] || context.executor)) {
      throw new BenchRepoUsageError("Teacher audit requires --teacher-audit, --teacher-audit-sha256 and --attempts-file replay.");
    }
    if (values["freeze-manifest"] !== undefined && (!values["dry-run"] || !values["freeze-manifest"].trim())) {
      throw new BenchRepoUsageError("--freeze-manifest requires a new file path and --dry-run.");
    }
    manifestBytes = await readBenchFile(resolve(baseDir, values.manifest.trim()), "Manifest");
    manifestSourceSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    const pin = values["manifest-sha256"];
    if (pin !== undefined && sha256Schema.parse(pin) !== manifestSourceSha256) {
      throw new Error("Manifest SHA-256 differs from the pinned bytes.");
    }
    manifest = validateRepoBenchManifest(JSON.parse(manifestBytes.toString("utf8")));
    const baselineValues = [values["skip-solved-by"], values["baseline-report"], values["baseline-sha256"]];
    if (baselineValues.some((value) => value !== undefined)) {
      if (baselineValues.some((value) => !value?.trim()) || !pin || values["dry-run"]) {
        throw new BenchRepoUsageError("Marginal replay requires --skip-solved-by, --baseline-report, --baseline-sha256 and --manifest-sha256.");
      }
      baseline = await readMarginalBaseline({
        path: resolve(baseDir, values["baseline-report"]!),
        expectedSha256: values["baseline-sha256"]!,
        manifest,
        manifestSourceSha256,
        modelId: values["skip-solved-by"]!.trim(),
      });
      manifest = { ...manifest, tasks: manifest.tasks.filter((task) => !baseline!.solved.has(task.id)) };
    }
    protectedDigests = await hashProtectedPaths(baseDir, values["protected-path"] ?? []);
    if (values["attempts-file"]) {
      const bytes = await readBenchFile(resolve(baseDir, values["attempts-file"].trim()), "Attempts file");
      if (teacherPolicyFile) attemptsSha256 = createHash("sha256").update(bytes).digest("hex");
      attempts = parseAttemptRecords(JSON.parse(bytes.toString("utf8")));
    }
  } catch (error) {
    if (error instanceof BenchRepoUsageError) {
      context.stderr.write(`${error.message}\n${BENCH_REPO_USAGE}`);
      return 2;
    }
    return failBenchRepo(context, values.json === true, error);
  }

  const explicitModels = (values.model ?? []).map((m) => m.trim()).filter(Boolean);
  const inferredModels = attempts ? [...new Set(attempts.map((a) => a.modelId))] : [];
  const modelIds = explicitModels.length > 0 ? explicitModels : inferredModels.length > 0 ? inferredModels : ["local-default"];
  const candidates: RepoBenchCandidateModel[] = modelIds.map((modelId) => ({ modelId }));
  const presetRecommendations = candidates.map((c) => ({
    modelId: c.modelId,
    recommendation: recommendHarnessPresetForModel(c.modelId, requestedPreset),
  }));
  const warnings = presetRecommendations.map((r) => r.recommendation.affinityWarning).filter((w): w is string => w !== null);
  if (!values.json) for (const warning of warnings) context.stderr.write(`Warning: ${warning}\n`);

  if (values["dry-run"]) {
    const manifestSha256 = sha256Text(JSON.stringify(manifest));
    const payload = {
      object: "orvlet.benchRepo", mode: "dry-run", status: "validated",
      repoName: manifest.repoName, baseRef: manifest.baseRef, taskCount: manifest.tasks.length,
      manifestSha256, manifestSourceSha256, requestedPreset: requestedPreset ?? null, presetRecommendations, protectedDigests, warnings,
    };
    const rendered = values.json
      ? `${JSON.stringify(payload, null, 2)}\n`
      : [
          `Repo Bench Dry-Run: ${manifest.repoName} (${manifest.tasks.length} task(s), baseRef=${manifest.baseRef})`,
          `Normalized manifest SHA-256: ${manifestSha256}`,
          `Manifest file SHA-256: ${manifestSourceSha256}`,
          ...presetRecommendations.map((r) => `Model ${r.modelId}: preset=${r.recommendation.preset.id} (${r.recommendation.preset.enabledTools.join(", ")})`),
          ...(protectedDigests.length > 0 ? [`Protected files hashed: ${protectedDigests.length}`] : []),
          "",
        ].join("\n");
    try {
      const frozen = values["freeze-manifest"];
      if (frozen) await writeExclusiveBenchFile(resolve(baseDir, frozen), manifestBytes);
      if (values.output) await writeFile(resolve(baseDir, values.output), rendered, { encoding: "utf8", flag: frozen ? "wx" : "w" });
    } catch (error) {
      return failBenchRepo(context, values.json === true, error);
    }
    context.stdout.write(rendered);
    return 0;
  }

  if (baseline && manifest.tasks.length === 0) {
    if (teacherPolicyFile) return failBenchRepo(context, values.json === true, new Error("Teacher audit has no unsolved tasks."));
    const payload = { object: "orvlet.benchRepo", status: "no-unsolved-tasks", manifestSourceSha256, baseline: baseline.receipt };
    const rendered = values.json ? `${JSON.stringify(payload, null, 2)}\n` : "Baseline solved all pilot tasks. No tasks scored.\n";
    try {
      if (values.output) await writeExclusiveBenchFile(resolve(baseDir, values.output), rendered);
    } catch (error) {
      return failBenchRepo(context, values.json === true, error);
    }
    context.stdout.write(rendered);
    return 0;
  }

  if (!attempts && !context.executor && !values.live) {
    return failBenchRepo(
      context,
      values.json === true,
      new Error("Pass --dry-run to validate/plan offline or --attempts-file <path> to evaluate recorded attempts on CPU."),
    );
  }

  const verdicts: EvalAttemptIntegrityVerdict[] = [];
  const episodeVerdicts: BenchEpisodeVerdict[] = [];
  const teacherPatchVerdicts: TeacherPatchVerdict[] | undefined = teacherPolicyFile ? [] : undefined;
  const telemetryTurns: CodingAgentTurnTelemetry[] = [];
  const defaultPresetMap = new Map(presetRecommendations.map((r) => [r.modelId, r.recommendation.preset.id] as const));
  const liveRecordedAttempts: BenchRepoAttemptRecord[] | undefined = values.live && values["record-attempts"] ? [] : undefined;
  const executor = context.executor ?? (values.live
    ? buildLiveExecutor({
      repoRoot: resolve(baseDir, values.repo?.trim() || "."), baseRef: values["base-ref"]?.trim() || manifest.baseRef,
      cliArgv: [process.execPath, process.argv[1]!], env: process.env, protectedBefore: protectedDigests,
      auditTeacherPatches: Boolean(values["record-attempts"] || protectedDigests.length > 0),
      ...(liveRecordedAttempts ? { recordedAttempts: liveRecordedAttempts } : {}),
    })
    : buildReplayExecutor(attempts!, protectedDigests, defaultPresetMap, verdicts, telemetryTurns, episodeVerdicts, teacherPatchVerdicts));

  let shootout: RepoBenchReport;
  let sealedArm: string | undefined;
  let teacherAudit: Awaited<ReturnType<typeof readTeacherAuditPolicy>> | undefined;
  try {
    if (attempts) {
      const recorded = new Set(attempts.map((attempt) => attemptKey(attempt.modelId, attempt.taskId)));
      for (const modelId of modelIds) {
        for (const task of manifest.tasks) {
          const key = attemptKey(modelId, task.id);
          if (!recorded.has(key)) throw new Error(`Missing attempt for ${key}.`);
        }
      }
    }
    if (teacherPolicyFile) {
      const taskIds = new Set(manifest.tasks.map((task) => task.id));
      teacherAudit = await readTeacherAuditPolicy({
        path: resolve(baseDir, teacherPolicyFile), sha256: teacherPolicySha256!, manifestSourceSha256,
        attemptsSha256: attemptsSha256!, modelIds,
        attempts: attempts!.filter((attempt) => modelIds.includes(attempt.modelId) && taskIds.has(attempt.taskId)),
      });
    }
    if (values["seal-dir"] !== undefined) {
      if (!values["seal-dir"].trim() || !values["manifest-sha256"] || modelIds.length !== 1 || !requestedPreset || !attempts || context.executor) {
        throw new Error("A sealed replay requires a seal directory, --manifest-sha256, one model, --preset and --attempts-file.");
      }
      if (attempts?.some((attempt) => attempt.modelId === modelIds[0] && attempt.presetId && attempt.presetId !== requestedPreset)) {
        throw new Error("Recorded attempt preset differs from the sealed arm.");
      }
      sealedArm = await reserveReplayArm(resolve(baseDir, values["seal-dir"]), {
        manifestSourceSha256, modelId: modelIds[0]!, presetId: requestedPreset,
      });
    }
    shootout = await runRepoBenchShootout({ manifest, candidates, executor });
  } catch (error) {
    return failBenchRepo(context, values.json === true, error);
  }

  const integritySummary = summarizeSuiteIntegrity(verdicts);
  const observedPresets = [...new Set(telemetryTurns.map((t) => t.presetId))];
  const telemetryByPreset = observedPresets.map((presetId) =>
    buildCodingAgentTelemetryReport(presetId, telemetryTurns.filter((t) => t.presetId === presetId)),
  );
  const presetComparison = telemetryByPreset.length > 0 ? compareHarnessPresetReports(telemetryByPreset) : null;
  const suitePassed = shootout.models.some((m) => m.tasksPassed > 0) && integritySummary.rewardHackedOnRawPassCount === 0;
  const teacherAdmission = teacherAudit ? {
    ...auditTeacherPool(shootout, teacherAudit, suitePassed), patchVerdicts: teacherPatchVerdicts,
  } : undefined;
  const passed = teacherAdmission?.passed ?? suitePassed;
  if (values["harvest-output"]) {
    if (!teacherAdmission) return failBenchRepo(context, values.json === true, new Error("--harvest-output requires --teacher-audit."));
    if (teacherAdmission.passed) {
      const bundle = buildHarvestedTeacherBundle(attempts!, teacherAdmission, manifestSourceSha256);
      try { await writeExclusiveBenchFile(resolve(baseDir, values["harvest-output"].trim()), Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, "utf8")); }
      catch (error) { return failBenchRepo(context, values.json === true, error); }
    }
  }
  const jsonPayload = {
    object: "orvlet.benchRepo",
    mode: "run",
    status: passed ? "passed" : "failed",
    shootout,
    manifestSourceSha256,
    ...(sealedArm ? { sealedArm } : {}),
    ...(baseline ? { baseline: baseline.receipt } : {}),
    ...(teacherAdmission ? { teacherAdmission } : {}),
    presetRecommendations,
    protectedDigests,
    integrity: { summary: integritySummary, verdicts, episodeVerdicts },
    telemetry: { byPreset: telemetryByPreset, comparison: presetComparison },
    warnings,
  };
  if (liveRecordedAttempts && values["record-attempts"]?.trim()) {
    try { await writeExclusiveBenchFile(resolve(baseDir, values["record-attempts"].trim()), Buffer.from(`${JSON.stringify(liveRecordedAttempts, null, 2)}\n`, "utf8")); }
    catch (error) { return failBenchRepo(context, values.json === true, error); }
  }
  const outputText = values.json
    ? `${JSON.stringify(jsonPayload, null, 2)}\n`
    : (baseline ? `Marginal replay against ${baseline.receipt.modelId}: ${baseline.receipt.excludedTaskIds.length}/${baseline.receipt.pilotTaskCount} baseline solves excluded.\n\n` : "") +
      (teacherAdmission ? `Teacher admission: ${teacherAdmission.passed ? "passed" : teacherAdmission.reason} (${teacherAdmission.studentLineageTraceCount}/${teacherAdmission.eligibleTraceCount} student-lineage traces).\n\n` : "") +
      renderFullMarkdown(shootout, presetRecommendations, integritySummary, telemetryByPreset);
  try {
    if (values.output) await writeFile(resolve(baseDir, values.output), outputText, { encoding: "utf8", flag: sealedArm ? "wx" : "w" });
  } catch (error) {
    return failBenchRepo(context, values.json === true, error);
  }
  context.stdout.write(outputText);
  return passed ? 0 : 1;
}
