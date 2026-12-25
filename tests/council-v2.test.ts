// Run with: pnpm exec tsx --test tests/council-v2.test.ts
// specs/model-council.md (Council 2.0): AX-7 RTV/PDR (arXiv:2604.16529), Kish n_eff (arXiv:2605.29800),
// and Calibrated Minority Sentinel advisory scorer (arXiv:2606.29270).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MODEL_COUNCIL_QUERY_SOURCE,
  buildPdrRefinePrompt,
  councilTrajectorySummarySchema,
  modelComparisonSchema,
  shouldSuggestRtvBracket,
  type CouncilSessionConfig,
} from "../packages/shared/src/model-comparisons.ts";
import { extractTrajectorySummary } from "../packages/services/src/model-comparisons/councilTrajectory.ts";
import { computeCouncilTelemetry, modelFamilyOf } from "../packages/services/src/model-comparisons/councilKish.ts";
import { scoreMinoritySentinel } from "../packages/services/src/model-comparisons/councilMinoritySentinel.ts";
import { buildPdrRefinePromptFromTurn } from "../packages/services/src/model-comparisons/councilPdr.ts";
import { partitionBracketEntrants } from "../packages/services/src/model-comparisons/councilRtv.ts";
import { createModelComparisonService } from "../packages/services/src/model-comparisons/modelComparisonService.ts";

const WORKSPACE = { workspacePath: "/local/council-v2", workspaceIdentity: "local-council-v2" };

test("TrajectorySummary extracts structured claims, evidence refs, risks, wordCount and validates against Zod", () => {
  const response = [
    "Recommendation: Switch the WAL writer in `packages/services/src/storage/wal.ts:84` to batched fsync every 15ms.",
    "- Benchmarked throughput jumped by 3.2x (from 420 req/s to 1340 req/s) with p99 latency under 18ms.",
    "- Verified deterministic replay against `tests/wal-replay.test.ts` and arXiv:2604.16529.",
    "- Risk: Crash recovery window expands up to 15ms unless power-loss barrier metadata is written.",
    "- Edge case: Concurrent compaction may trigger a race condition if lock ordering is not preserved.",
  ].join("\n");

  const summary = extractTrajectorySummary({
    seatId: "seat-0",
    modelId: "anthropic/claude-sonnet-4",
    text: response,
  });

  const parsed = councilTrajectorySummarySchema.safeParse(summary);
  assert.equal(parsed.success, true);
  assert.equal(summary.seatId, "seat-0");
  assert.equal(summary.modelId, "anthropic/claude-sonnet-4");
  assert.match(summary.coreHypothesis, /batched fsync/u);
  assert.ok(summary.keyClaims.length >= 2);
  assert.ok(summary.evidenceRefs.some((ref) => ref.includes("packages/services/src/storage/wal.ts:84")));
  assert.ok(summary.evidenceRefs.some((ref) => ref.includes("15ms")));
  assert.ok(summary.unresolvedRisks.length >= 2);
  assert.ok(summary.confidence > 0.65 && summary.confidence <= 0.95);
  assert.ok(summary.wordCount > 45);
});

test("Kish n_eff handles identical seats (~1), orthogonal seats (~N), partial correlation and family diversity", () => {
  const sameText = "Adopt optimistic locking with version tokens on the session store to prevent lost updates.";
  const identical = computeCouncilTelemetry({
    chairStrategy: "single-pass",
    seats: [
      { seatId: "seat-0", modelId: "anthropic/claude-opus-4", text: sameText },
      { seatId: "seat-1", modelId: "anthropic/claude-sonnet-4", text: sameText },
      { seatId: "seat-2", modelId: "openrouter/claude-3-7-sonnet", text: sameText },
      { seatId: "seat-3", modelId: "anthropic/claude-haiku-4", text: sameText },
    ],
  });
  assert.equal(identical.seatCount, 4);
  assert.equal(identical.meanPairwiseCorrelation, 1);
  assert.equal(identical.effectiveVotes, 1);
  assert.equal(identical.familyDiversityCount, 1);

  const orthogonal = computeCouncilTelemetry({
    chairStrategy: "single-pass",
    seats: [
      { seatId: "seat-0", modelId: "anthropic/claude-sonnet-4", text: "PostgreSQL vacuum freeze autovacuum catalog tuple visibility." },
      { seatId: "seat-1", modelId: "openai/gpt-5", text: "Kubernetes ingress Envoy circuit breaker envoyproxy upstream timeout." },
      { seatId: "seat-2", modelId: "google/gemini-2.5-pro", text: "WebAssembly SIMD linear memory allocator wasm32 table." },
      { seatId: "seat-3", modelId: "ollama/qwen3-32b", text: "Metal compute shader threadgroup barrier bfloat16 quantization." },
    ],
  });
  assert.equal(orthogonal.seatCount, 4);
  assert.equal(orthogonal.meanPairwiseCorrelation, 0);
  assert.equal(orthogonal.effectiveVotes, 4);
  assert.equal(orthogonal.familyDiversityCount, 4);

  // Formula verification on partial overlap.
  const partial = computeCouncilTelemetry({
    chairStrategy: "single-pass",
    seats: [
      { seatId: "seat-0", modelId: "anthropic/claude-sonnet-4", text: "Cache invalidation queue backpressure metrics latency monitor." },
      { seatId: "seat-1", modelId: "openai/gpt-5", text: "Cache invalidation queue retries circuit breaker logging." },
      { seatId: "seat-2", modelId: "google/gemini-2.5-pro", text: "Cache invalidation schema migration rollback safety check." },
    ],
  });
  const expectedNeff = 3 / (1 + 2 * Math.max(0, partial.meanPairwiseCorrelation));
  assert.ok(Math.abs(partial.effectiveVotes - expectedNeff) < 0.02);
  assert.ok(partial.effectiveVotes > 1 && partial.effectiveVotes < 3);
  assert.equal(partial.familyDiversityCount, 3);
  assert.equal(modelFamilyOf("ollama/qwen3-8b"), "qwen");
  assert.equal(modelFamilyOf("mlx/qwen2.5-coder"), "qwen");
  assert.equal(modelFamilyOf("openai/o3-mini"), "openai-o");
});

test("Minority Sentinel triggers inspect-minority on correlated low-detail majority vs high-evidence minority and stays advisoryOnly", () => {
  const vagueMajority =
    "Overall this looks good and is probably fine to ship. Maybe there could be minor issues, " +
    "it seems reasonable and might work well enough to proceed and approve without major changes.";
  const highEvidenceMinority =
    "Do not ship yet — reject until fixed. Counterexample: on closer inspection, `packages/services/src/auth/token.ts:142` " +
    "fails when clock skew exceeds 30s and introduces an off-by-one race condition in `verifyNonce()` causing 14.5% token rejections. " +
    "Verified by reproducing edge case in `tests/auth-skew.test.ts:55` (RFC 7519). Instead of ignoring skew, clamp leeway to 60s.";

  const seats = [
    { seatId: "seat-0", modelId: "openai/gpt-4o", text: vagueMajority, overallScore: 8.5 },
    { seatId: "seat-1", modelId: "openai/gpt-4o-mini", text: `${vagueMajority} Generally looks fine.`, overallScore: 8.4 },
    { seatId: "seat-2", modelId: "openai/gpt-4.1", text: `${vagueMajority} Probably safe to proceed.`, overallScore: 8.6 },
    { seatId: "seat-3", modelId: "anthropic/claude-sonnet-4", text: highEvidenceMinority, nonVoting: true, overallScore: 4.5 },
  ];
  const telemetry = computeCouncilTelemetry({ seats, chairStrategy: "single-pass" });
  const started = performance.now();
  const sentinel = scoreMinoritySentinel({
    seats: seats.map((seat) => ({ ...seat, summary: extractTrajectorySummary(seat) })),
    pairwiseCorrelationMatrix: telemetry.pairwiseCorrelationMatrix!,
    disagreements: ["Token skew race condition in verifyNonce()"],
    dissenterHighlights: ["Clock skew > 30s fails in token.ts:142"],
  });
  const elapsedMs = performance.now() - started;

  assert.equal(sentinel.status, "inspect-minority");
  assert.equal(sentinel.advisoryOnly, true);
  assert.ok(sentinel.overrideConfidence >= 0.58 && sentinel.overrideConfidence <= 0.95);
  assert.ok(sentinel.rationaleFactors.length >= 2);
  assert.deepEqual(sentinel.minoritySeatIds, ["seat-3"]);
  assert.ok(sentinel.fingerprint);
  assert.ok(sentinel.fingerprint.majorityHomogeneity >= 0.65);
  assert.ok(sentinel.fingerprint.minoritySpecificityRatio >= 1.8);
  assert.ok(sentinel.fingerprint.dissenterEvidenceDensity >= 0.5);
  assert.ok(sentinel.fingerprint.selfCorrectionSignals >= 0.3);
  assert.ok(elapsedMs < 25, `Minority sentinel scoring should stay sub-millisecond/fast, took ${elapsedMs}ms`);

  // Diverse high-evidence majority vs vague unsupported minority -> majority-supported.
  const strongMajA =
    "Approve and ship: verified `src/pool.ts:44` drains connections in 12ms (0% leak across 5000 req/s in `tests/pool.test.ts:18`).";
  const strongMajB =
    "Proceed: `src/db/tx.ts:91` enforces serializable snapshot isolation; benchmarked p99 8ms with RFC 9110 idempotency keys.";
  const strongMajC =
    "Recommend adopting: `src/metrics/gauge.ts:27` confirms memory stays below 128MB across 10x load replay.";
  const weakMinority =
    "Reject this maybe because it feels unclear and might perhaps have some unknown problem somewhere, not sure.";
  const diverseSeats = [
    { seatId: "seat-0", modelId: "anthropic/claude-sonnet-4", text: strongMajA, overallScore: 9.0 },
    { seatId: "seat-1", modelId: "openai/gpt-5", text: strongMajB, overallScore: 8.8 },
    { seatId: "seat-2", modelId: "google/gemini-2.5-pro", text: strongMajC, overallScore: 9.1 },
    { seatId: "seat-3", modelId: "ollama/llama3-70b", text: weakMinority, nonVoting: true, overallScore: 4.0 },
  ];
  const diverseTelemetry = computeCouncilTelemetry({ seats: diverseSeats, chairStrategy: "single-pass" });
  const majoritySupported = scoreMinoritySentinel({
    seats: diverseSeats.map((seat) => ({ ...seat, summary: extractTrajectorySummary(seat) })),
    pairwiseCorrelationMatrix: diverseTelemetry.pairwiseCorrelationMatrix!,
  });
  assert.equal(majoritySupported.status, "majority-supported");
  assert.equal(majoritySupported.advisoryOnly, true);
  assert.ok(majoritySupported.overrideConfidence < 0.58);

  // Aligned panel -> status "aligned".
  const alignedText = "Proceed with batched indexing in `src/index.ts:20` at 10ms intervals.";
  const alignedSeats = [
    { seatId: "seat-0", modelId: "anthropic/claude-sonnet-4", text: alignedText, overallScore: 9.0 },
    { seatId: "seat-1", modelId: "openai/gpt-5", text: alignedText, overallScore: 9.0 },
    { seatId: "seat-2", modelId: "google/gemini-2.5-pro", text: alignedText, overallScore: 8.8 },
  ];
  const alignedTelemetry = computeCouncilTelemetry({ seats: alignedSeats, chairStrategy: "single-pass" });
  const alignedSentinel = scoreMinoritySentinel({
    seats: alignedSeats.map((seat) => ({ ...seat, summary: extractTrajectorySummary(seat) })),
    pairwiseCorrelationMatrix: alignedTelemetry.pairwiseCorrelationMatrix!,
  });
  assert.equal(alignedSentinel.status, "aligned");
  assert.equal(alignedSentinel.advisoryOnly, true);
  assert.ok(alignedSentinel.overrideConfidence <= 0.15);
});

test("rtv-bracket runs pairwise/small-group tournament over anonymized TrajectorySummaries and persists full provenance", async (t) => {
  assert.deepEqual(partitionBracketEntrants([1, 2, 3, 4]), [[1, 2], [3, 4]]);
  assert.deepEqual(partitionBracketEntrants([1, 2, 3, 4, 5]), [[1, 2], [3, 4, 5]]);
  assert.equal(
    shouldSuggestRtvBracket(
      Array.from({ length: 4 }, () => ({ status: "done", text: "word ".repeat(350) })),
    ),
    true,
  );
  assert.equal(
    shouldSuggestRtvBracket(
      Array.from({ length: 3 }, () => ({ status: "done", text: "word ".repeat(500) })),
    ),
    false,
  );

  const dir = await mkdtemp(join(tmpdir(), "orvlet-council-rtv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const models = [
    "anthropic/claude-sonnet-4",
    "openai/gpt-5",
    "google/gemini-2.5-pro",
    "ollama/qwen3-32b",
    "deepseek/deepseek-r1",
  ];
  const config: CouncilSessionConfig = {
    preset: "code-review",
    seats: [
      { model: models[0]!, role: "Architecture" },
      { model: models[1]!, role: "Performance" },
      { model: models[2]!, role: "Security" },
      { model: models[3]!, role: "Reliability" },
      { model: models[4]!, role: "Red-team", nonVoting: true },
    ],
    rubric: [
      { id: "correctness", label: "Correctness" },
      { id: "security", label: "Security" },
    ],
    targetBar: 8.5,
    chairModel: models[0]!,
    autoRunChair: true,
    chairStrategy: "rtv-bracket",
  };

  const chairPrompts: string[] = [];
  const service = createModelComparisonService({
    dir,
    shuffleDelegates: (indexes) => [...indexes],
    isConfiguredCouncilModel: () => true,
    generateText: async ({ selection, messages, querySource }) => {
      if (querySource !== MODEL_COUNCIL_QUERY_SOURCE) {
        const longFiller = "Detailed independent architectural analysis covering throughput, isolation, and error handling. ".repeat(30);
        return {
          text: [
            `Recommendation: Harden ${selection.modelId} path in \`src/router.ts:42\` with bounded retries (25ms).`,
            `- Verified claim for ${selection.modelId} across 400 req/s load.`,
            `- Risk: Timeout storm under partition in \`src/router.ts:98\`.`,
            longFiller,
          ].join("\n"),
          usage: { inputTokens: 30, outputTokens: 120 },
        };
      }
      const prompt = messages[0]!.content;
      chairPrompts.push(prompt);
      if (prompt.includes("Recursive Tournament Voting (RTV) council bracket")) {
        return {
          text: JSON.stringify({
            winner: 1,
            rationale: "Stronger concrete file-line evidence and lower tail risk.",
            carriedForwardRisks: ["Timeout storm under partition must remain bounded."],
          }),
          usage: { inputTokens: 40, outputTokens: 25 },
        };
      }
      return {
        text: JSON.stringify({
          consensus: "Bound retry budgets and isolate router timeout handling.",
          disagreements: ["Optimal backoff ceiling differs between 25ms and 100ms."],
          scores: models.map((_, idx) => ({ delegate: idx + 1, score: 9.0, rationale: "Solid analysis." })),
          rubricScores: models.flatMap((_, idx) =>
            config.rubric.map(({ id }) => ({ delegate: idx + 1, criterionId: id, score: 9.0, rationale: "Cleared." })),
          ),
          dissenterHighlights: ["Verify partition timeout storm under burst load."],
          recommendation: "Harden src/router.ts:42 with bounded retries and jittered backoff.",
        }),
        usage: { inputTokens: 100, outputTokens: 80 },
      };
    },
  });
  t.after(() => service.disposeAll());

  const session = await service.createComparison({ mode: "side-by-side", models, config });
  await service.sendPrompt({ ...WORKSPACE, comparisonId: session.id, prompt: "Review the router retry design." });
  await service.whenIdle(session.id);

  // 5 entrants -> Round 1: 2 matches (pair + trio) -> Round 2: 1 final match -> 1 final synthesis = 4 chair calls!
  assert.equal(chairPrompts.length, 4);
  for (const prompt of chairPrompts) {
    assert.doesNotMatch(prompt, /anthropic\/|openai\/|google\/|ollama\/|deepseek\//u, "model IDs must never leak to bracket or chair prompts");
  }
  assert.match(chairPrompts[0]!, /Round 1, Match 1/u);
  assert.match(chairPrompts[1]!, /Round 1, Match 2/u);
  assert.match(chairPrompts[2]!, /Round 2, Match 1/u);
  assert.match(chairPrompts[3]!, /RTV Tournament Bracket Provenance/u);

  const view = (await service.getComparison({ comparisonId: session.id }))!;
  const verdict = view.turns[0]?.council;
  assert.ok(verdict);
  assert.equal(verdict.status, "done");
  assert.equal(verdict.chairStrategy, "rtv-bracket");
  assert.equal(verdict.trajectorySummaries?.length, 5);
  assert.equal(verdict.bracketRounds?.length, 2);
  assert.equal(verdict.bracketRounds?.[0]?.matches.length, 2);
  assert.deepEqual(verdict.bracketRounds?.[0]?.matches[0]?.entrantSeatIds, ["seat-0", "seat-1"]);
  assert.deepEqual(verdict.bracketRounds?.[0]?.matches[1]?.entrantSeatIds, ["seat-2", "seat-3", "seat-4"]);
  assert.equal(verdict.bracketRounds?.[1]?.matches.length, 1);
  assert.deepEqual(verdict.bracketRounds?.[1]?.advancingSeatIds, ["seat-0"]);
  // Token usage aggregated across 3 bracket matches (3*40=120 in, 3*25=75 out) + final synthesis (100 in, 80 out).
  assert.equal(verdict.inputTokens, 220);
  assert.equal(verdict.outputTokens, 155);
  assert.equal(verdict.telemetry?.seatCount, 5);
  assert.equal(verdict.telemetry?.familyDiversityCount, 5);
  assert.equal(verdict.telemetry?.chairStrategy, "rtv-bracket");
  assert.equal(verdict.telemetry?.suggestedRtvBracket, true);
  assert.equal(verdict.minoritySentinel?.advisoryOnly, true);

  // Persisted JSON round-trips through strict modelComparisonSchema.
  const persisted = modelComparisonSchema.parse(
    JSON.parse(await readFile(join(dir, `${session.id}.json`), "utf8")),
  );
  assert.equal(persisted.turns[0]?.council?.bracketRounds?.length, 2);

  // PDR prompt distills winning hypothesis, verified agreements, and unresolved risks without leaking model IDs.
  const pdrPrompt = buildPdrRefinePromptFromTurn(view.turns[0]!);
  assert.match(pdrPrompt, /Winning hypothesis to build on:/u);
  assert.match(pdrPrompt, /Harden src\/router\.ts:42/u);
  assert.match(pdrPrompt, /Verified agreements to preserve:/u);
  assert.match(pdrPrompt, /Unresolved risks and dissenting concerns to address:/u);
  assert.match(pdrPrompt, /Timeout storm under partition/u);
  assert.doesNotMatch(pdrPrompt, /anthropic\/|openai\/|google\/|ollama\/|deepseek\//u);

  const pdrWithMinority = buildPdrRefinePrompt({
    prompt: "Original plan",
    recommendation: "Ship v1",
    consensus: "API shape is clear.",
    disagreements: ["Cache TTL needs tuning."],
    minoritySentinel: {
      status: "inspect-minority",
      overrideConfidence: 0.74,
      rationaleFactors: ["Minority identified concrete skew bug at token.ts:142."],
      advisoryOnly: true,
    },
  });
  assert.match(pdrWithMinority, /Advisory minority check:/u);
  assert.match(pdrWithMinority, /token\.ts:142/u);
});
