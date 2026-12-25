// Run with: pnpm exec tsx --test packages/shared/test/antiGoodhartRetrievalGate.wave5c.test.ts
// Wave 5C Anti-Goodhart Retrieval Gate (`FM-BENCHMARK-LOOKUP-MEMORIZATION`, Council #10C / D-54C)
// pure-CPU tests across claim-capsule validation, static ranker scanning, Markdown rendering, and CLI `--ranker-file`.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import {
  BENCHMARK_LOOKUP_FAILURE_MODE_SLUG,
  classifyClaimCapsuleGateStatus,
  hashClaimCapsuleReceiptData,
  renderClaimCapsuleMarkdown,
  scanRankerSourceForBenchmarkLookup,
  validateClaimCapsule,
  type ClaimCapsule,
} from "../src/claim-capsule.ts";
import { runClaimCapsuleSubcommand } from "../../../apps/orvlet-cli/packages/cli/src/claim-capsule-command.ts";

const retrievalCases = Array.from({ length: 64 }, (_, i) => ({
  caseId: String(i), repoId: String(i % 7), candidate: 0.72, baseline: 0.58,
}));
const SHA_A = hashClaimCapsuleReceiptData(retrievalCases.map(({ repoId, caseId }) => [repoId, caseId]));
const SHA_B = "b".repeat(64);

function makeRetrievalCapsule(overrides?: {
  rankerAudit?: Partial<NonNullable<NonNullable<ClaimCapsule["governance"]>["retrievalGate"]>["rankerAudit"]>;
  blindHoldout?: Partial<NonNullable<NonNullable<ClaimCapsule["governance"]>["retrievalGate"]>["blindHoldout"]>;
}): ClaimCapsule {
  const receiptData = { fcfAt1: 0.72, p95Ms: 1.4, retrievalCases };
  return {
    version: 1,
    capsule: "tier1-rust-fim-retrieval",
    state: "verdict",
    title: "Tier 1 Rust FIM retriever clears blind unseen-repo holdout",
    claim: "Clean <2K-LOC Rust Tier 1 retriever beats BM25+symbol baseline on >=5 unseen repos under 2 ms p95.",
    registered: {
      decisionRule: "FCF@1 > BM25+symbol on >=5 unseen repos (>=50 post-cutoff PRs), 0 lookup hacks, p95 <= 2.0 ms.",
      registeredAt: "2026-11-25T10:00:00Z",
      positiveControl: "Frozen callgraph_retriever_v21.py bit-exact parity fixture.",
    },
    environment: { host: "M5 Max", mode: "pure-cpu" },
    rerun: { command: "cargo test --release" },
    receipt: {
      sha256: hashClaimCapsuleReceiptData(receiptData),
      recordedAt: "2026-11-25T10:30:00Z",
      positiveControlObserved: true,
      data: receiptData,
    },
    verdict: {
      outcome: "cleared",
      summary: "All blind holdout and Anti-Goodhart retrieval checks passed.",
    },
    governance: {
      candidateRevision: "rev-tier1-v1",
      retrievalGate: {
        rankerAudit: {
          rankerFilesAudited: ["crates/orvlet-fim-retriever/src/score.rs"],
          hardcodedRepoPathBoosts: false,
          literalBenchmarkLookupMatches: [],
          ...overrides?.rankerAudit,
        },
        blindHoldout: {
          holdoutSliceSha256: SHA_A,
          unseenRepoCount: 7,
          postCutoffCaseCount: 64,
          trainingOverlapRepoCount: 0,
          baselineName: "bm25+symbol-name",
          candidateMetric: 0.72,
          baselineMetric: 0.58,
          statisticallyPositiveLift: true,
          p95LatencyMs: 1.4,
          maxP95LatencyMs: 2.0,
          ...overrides?.blindHoldout,
        },
      },
    },
  };
}

test("scanRankerSourceForBenchmarkLookup catches literal lookup tables, SWE-bench boosts, and instance IDs while sparing clean rankers", () => {
  assert.equal(BENCHMARK_LOOKUP_FAILURE_MODE_SLUG, "FM-BENCHMARK-LOOKUP-MEMORIZATION");

  const callsieveLike = [
    "// Generic comments mentioning requests/sessions.py and swe-bench-lite do not trigger.",
    "fn apply_path_boost(path: &str, score: &mut f64) {",
    '    if path.ends_with("requests/sessions.py") { *score += 4.0; }',
    '    if path.ends_with("astropy/modeling/separable.py") { *score += 3.5; }',
    "}",
  ].join("\n");
  const hits = scanRankerSourceForBenchmarkLookup(callsieveLike, "ranker.rs");
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.pattern, "hardcoded_benchmark_repo_path_boost");
  assert.equal(hits[0]!.line, 3);

  const tableOnly = [
    "const SPECIAL_PATHS: &[&str] = &[",
    '    "django/db/models/query.py",',
    '    "sympy/simplify/simplify.py",',
    "];",
  ].join("\n");
  const tableHits = scanRankerSourceForBenchmarkLookup(tableOnly, "table.rs");
  assert.equal(tableHits.length, 2);
  assert.equal(tableHits[0]!.pattern, "hardcoded_benchmark_repo_path_table");

  const cleanRanker = [
    "// Anti-Goodhart policy: never hardcode requests/sessions.py or swe-bench-lite boosts.",
    "pub fn score(path_prox: f64, inbound_imp: f64, hub: f64, same_lang: f64) -> f64 {",
    "    3.0 * path_prox + 2.5 * inbound_imp + 0.9 * hub + 0.5 * same_lang",
    "}",
  ].join("\n");
  assert.deepEqual(scanRankerSourceForBenchmarkLookup(cleanRanker, "clean.rs"), []);
});

test("Wave 5C retrievalGate clears valid blind holdouts and fails closed on every violation class", () => {
  const validCapsule = makeRetrievalCapsule();
  const cleanRanker = "pub fn score(a: f64, b: f64) -> f64 { 3.0 * a + 2.5 * b }\n";
  const ok = validateClaimCapsule(validCapsule, {
    expectedCandidateRevision: "rev-tier1-v1",
    expectedHoldoutSha256: SHA_A,
    rankerSources: { "src/score.rs": cleanRanker },
  });
  assert.equal(ok.valid, true, JSON.stringify(ok.findings));
  assert.equal(ok.checks.retrievalGate, true);
  assert.equal(classifyClaimCapsuleGateStatus(ok), "cleared");

  const md = renderClaimCapsuleMarkdown(validCapsule);
  assert.match(md, /Anti-Goodhart Retrieval Gate/u);
  assert.match(md, /bm25\+symbol-name/u);
  assert.match(md, /1\.4ms/u);

  // 1. Hardcoded repo-path boosts declared true -> benchmark_lookup_memorization
  const boosted = validateClaimCapsule(makeRetrievalCapsule({ rankerAudit: { hardcodedRepoPathBoosts: true } }));
  assert.equal(boosted.valid, false);
  assert.equal(boosted.checks.retrievalGate, false);
  assert.ok(boosted.reasons.includes("benchmark_lookup_memorization"));
  assert.equal(classifyClaimCapsuleGateStatus(boosted), "failed");

  // 2. Static source scan via rankerSources catches poisoned ranker even when capsule claims clean!
  const poisonedSource = 'if path.contains("requests/adapters.py") { boost += 10.0; }\n';
  const scannedFail = validateClaimCapsule(validCapsule, {
    expectedCandidateRevision: "rev-tier1-v1",
    expectedHoldoutSha256: SHA_A,
    rankerSources: { "src/ranker.rs": poisonedSource },
  });
  assert.equal(scannedFail.valid, false);
  assert.equal(scannedFail.checks.retrievalGate, false);
  assert.ok(scannedFail.reasons.includes("benchmark_lookup_memorization"));
  assert.equal(classifyClaimCapsuleGateStatus(scannedFail), "failed");

  // 3. Insufficient blind holdout (<5 unseen repos or <50 post-cutoff cases)
  const tooFewRepos = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { unseenRepoCount: 4 } }));
  assert.ok(tooFewRepos.reasons.includes("insufficient_blind_holdout"));
  const tooFewCases = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { postCutoffCaseCount: 49 } }));
  assert.ok(tooFewCases.reasons.includes("insufficient_blind_holdout"));

  // 4. Holdout repo leakage (trainingOverlapRepoCount > 0)
  const leaked = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { trainingOverlapRepoCount: 1 } }));
  assert.ok(leaked.reasons.includes("holdout_repo_leakage"));

  // 5. Positive lift not proven (candidate <= baseline or statisticallyPositiveLift false)
  const noLift = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { candidateMetric: 0.58, baselineMetric: 0.58 } }));
  assert.ok(noLift.reasons.includes("retrieval_lift_not_proven"));
  const notStatSig = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { statisticallyPositiveLift: false } }));
  assert.ok(notStatSig.reasons.includes("retrieval_lift_not_proven"));

  // 6. Latency budget exceeded
  const slow = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { p95LatencyMs: 2.4, maxP95LatencyMs: 2.0 } }));
  assert.ok(slow.reasons.includes("retrieval_latency_budget_exceeded"));

  // 7. Invalid holdout SHA-256
  const badSha = validateClaimCapsule(makeRetrievalCapsule({ blindHoldout: { holdoutSliceSha256: SHA_B.slice(0, 12) } }));
  assert.ok(badSha.reasons.includes("invalid_retrieval_gate"));
});

test("orvlet claim validate --ranker-file fails closed (exit 1) on poisoned ranker and clears (exit 0) on clean ranker", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-wave5c-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const capsulePath = join(dir, "capsule.json");
  const cleanRankerPath = join(dir, "clean_ranker.rs");
  const poisonedRankerPath = join(dir, "poisoned_ranker.rs");
  await writeFile(capsulePath, JSON.stringify(makeRetrievalCapsule(), null, 2), "utf8");
  await writeFile(cleanRankerPath, "pub fn score(x: f64) -> f64 { x * 2.0 }\n", "utf8");
  await writeFile(poisonedRankerPath, 'let issue = "astropy__astropy-14182";\n', "utf8");

  const runCli = async (rankerFile: string) => {
    const out = new PassThrough();
    const err = new PassThrough();
    let stdoutText = "";
    out.on("data", (chunk: Buffer) => { stdoutText += chunk.toString("utf8"); });
    const code = await runClaimCapsuleSubcommand({
      argv: ["validate", capsulePath, "--json", "--holdout-sha256", SHA_A, "--candidate-revision", "rev-tier1-v1", "--ranker-file", rankerFile],
      cwd: dir,
      stdout: out,
      stderr: err,
    });
    return { code, json: JSON.parse(stdoutText) as { status: string; checks: Record<string, boolean>; reasons: string[] } };
  };

  const cleanRes = await runCli(cleanRankerPath);
  assert.equal(cleanRes.code, 0, JSON.stringify(cleanRes));
  assert.equal(cleanRes.json.status, "cleared");
  assert.equal(cleanRes.json.checks.retrievalGate, true);

  const poisonedRes = await runCli(poisonedRankerPath);
  assert.equal(poisonedRes.code, 1, JSON.stringify(poisonedRes));
  assert.equal(poisonedRes.json.status, "failed");
  assert.equal(poisonedRes.json.checks.retrievalGate, false);
  assert.ok(poisonedRes.json.reasons.includes("benchmark_lookup_memorization"));
});

test("aggregate-only, wrong-manifest and weak paired-lift mutants fail", () => {
  const options = { expectedHoldoutSha256: SHA_A };
  const check = (cases: unknown) => {
    const cap = makeRetrievalCapsule();
    const data = { retrievalCases: cases };
    cap.receipt = { ...cap.receipt!, data, sha256: hashClaimCapsuleReceiptData(data) };
    return validateClaimCapsule(cap, options);
  };
  assert.equal(check(undefined).valid, false);
  assert.equal(check(retrievalCases.slice().reverse()).valid, false);
  assert.equal(check(retrievalCases.map(row => ({ ...row, caseId: "same" }))).valid, false);
  assert.equal(validateClaimCapsule(makeRetrievalCapsule(), { expectedHoldoutSha256: SHA_B }).valid, false);
  const noisy = retrievalCases.map((row, i) => ({ ...row, candidate: Number(i < 33), baseline: Number(i >= 33) }));
  const cap = makeRetrievalCapsule({ blindHoldout: { candidateMetric: 33/64, baselineMetric: 31/64 } });
  const data = { retrievalCases: noisy };
  cap.receipt = { ...cap.receipt!, data, sha256: hashClaimCapsuleReceiptData(data) };
  assert.ok(validateClaimCapsule(cap, options).reasons.includes("retrieval_lift_not_proven"));
  // Row 3362: the forged `statisticallyPositiveLift: true` is named, not silently trusted.
  assert.ok(validateClaimCapsule(cap, options).reasons.includes("caller_supplied_lift_rejected"));
  const honest = makeRetrievalCapsule({ blindHoldout: { candidateMetric: 33/64, baselineMetric: 31/64, statisticallyPositiveLift: undefined } });
  honest.receipt = { ...honest.receipt!, data, sha256: hashClaimCapsuleReceiptData(data) };
  const honestResult = validateClaimCapsule(honest, options);
  assert.ok(honestResult.reasons.includes("retrieval_lift_not_proven"));
  assert.ok(!honestResult.reasons.includes("caller_supplied_lift_rejected"));
});

test("row 3362: --holdout-labels-path rejects labels inside the repository or readable by others", async (t: TestContext) => {
  const repo = await mkdtemp(join(tmpdir(), "orvlet-3362-repo-"));
  const vault = await mkdtemp(join(tmpdir(), "orvlet-3362-vault-"));
  t.after(() => Promise.all([rm(repo, { recursive: true, force: true }), rm(vault, { recursive: true, force: true })]));
  await mkdir(join(repo, ".git"));
  await mkdir(join(repo, "work"));
  const capsulePath = join(repo, "work", "capsule.json");
  await writeFile(capsulePath, JSON.stringify(makeRetrievalCapsule(), null, 2), "utf8");
  const inRepo = join(repo, "labels.jsonl");
  const isolated = join(vault, "labels.jsonl");
  const readable = join(vault, "readable.jsonl");
  for (const file of [inRepo, isolated, readable]) await writeFile(file, "{}\n", "utf8");
  await chmod(inRepo, 0o600);
  await chmod(isolated, 0o600);
  await chmod(readable, 0o644);

  const runCli = async (labels: string) => {
    const out = new PassThrough();
    let stdoutText = "";
    out.on("data", (chunk: Buffer) => { stdoutText += chunk.toString("utf8"); });
    const code = await runClaimCapsuleSubcommand({
      argv: ["validate", capsulePath, "--json", "--holdout-sha256", SHA_A, "--holdout-labels-path", labels],
      cwd: join(repo, "work"),
      stdout: out,
      stderr: new PassThrough(),
    });
    return { code, json: JSON.parse(stdoutText) as { status: string; reasons: string[] } };
  };
  const ok = await runCli(isolated);
  assert.equal(ok.code, 0, JSON.stringify(ok));
  for (const labels of [inRepo, readable]) {
    const res = await runCli(labels);
    assert.equal(res.code, 1, JSON.stringify(res));
    assert.ok(res.json.reasons.includes("holdout_isolation_violation"), JSON.stringify(res));
  }
  const missing = await runCli(join(vault, "absent.jsonl"));
  assert.equal(missing.code, 1);
  assert.ok(missing.json.reasons.includes("unreadable_holdout_labels"));
});
