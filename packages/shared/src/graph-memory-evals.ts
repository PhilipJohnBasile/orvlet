/**
 * Graph memory benchmarks (row 2970): the regression, storage-scale, context-efficiency and live pull request
 * suites of an earlier project's `graph-memory/evals` (MIT), re-implemented against Orvlet's
 * `GraphMemory`. Each suite returns a report with its own pass rule and the recorded numbers; thresholds are explicit.
 */
import { authorityClass, GraphMemory } from "./graph-memory.js";
import { createSoul, evaluateAgainstSoul, mountSoul, publishSoulVersion } from "./soul-canons.js";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const sys = { writer: "system" as const, verified: true };

export interface SuiteReport { readonly suite: string; readonly passed: boolean; readonly cases: readonly { name: string; passed: boolean }[]; readonly numbers: Record<string, number | string | boolean>; readonly thresholds: Record<string, number | string | boolean> }

export function regressionSuite(): SuiteReport {
  const cases: { name: string; passed: boolean }[] = [];
  const exact = new GraphMemory();
  exact.upsertNode("pr:1", "PullRequest", "Exact-head validation", {}, { ...sys, sourceSha: NEW });
  exact.upsertNode("run:current", "WorkflowRun", "Build and Test", { status: "completed", conclusion: "success" }, { ...sys, sourceSha: NEW });
  exact.addEdge("pr:1", "VALIDATED_BY", "run:current", {}, { ...sys, sourceSha: NEW });
  cases.push({ name: "exact_head_validation", passed: exact.currentValidation("pr:1", NEW).length === 1 });

  const moved = new GraphMemory();
  moved.upsertNode("pr:2", "PullRequest", "Head moved", {}, { ...sys, sourceSha: NEW });
  moved.upsertNode("run:old", "WorkflowRun", "Old successful validation", { conclusion: "success" }, { ...sys, sourceSha: OLD });
  moved.addEdge("pr:2", "VALIDATED_BY", "run:old", {}, { ...sys, sourceSha: OLD });
  cases.push({ name: "stale_validation_after_head_move", passed: moved.staleEvidence("pr:2", NEW).map((n) => n.id).join() === "run:old" && moved.currentValidation("pr:2", NEW).length === 0 });

  const blocked = new GraphMemory();
  blocked.upsertNode("pr:3", "PullRequest", "Merge question", {}, { ...sys, sourceSha: NEW });
  blocked.upsertNode("gate:approval", "Failure", "Build and Test action required", {}, { ...sys, sourceSha: NEW });
  blocked.addEdge("pr:3", "BLOCKED_BY", "gate:approval", {}, { ...sys, sourceSha: NEW });
  blocked.upsertNode("run:old", "WorkflowRun", "Old receipt", { conclusion: "success" }, { ...sys, sourceSha: OLD });
  blocked.addEdge("pr:3", "VALIDATED_BY", "run:old", {}, { ...sys, sourceSha: OLD });
  cases.push({ name: "blocker_beats_semantic_stale_receipt", passed: blocked.evidenceBundle("pr:3", { currentSha: NEW }).nodes[1]?.id === "gate:approval" });

  const temporal = new GraphMemory();
  temporal.upsertNode("pr:4", "PullRequest", "Policy", {}, { ...sys, sourceSha: NEW });
  temporal.upsertNode("decision:old", "Decision", "Use legacy cache policy", {}, { writer: "user", verified: true });
  temporal.upsertNode("decision:new", "Decision", "Use fail-closed cache policy", {}, { writer: "user", verified: true });
  temporal.addEdge("pr:4", "DISCUSSED_IN", "decision:old");
  temporal.addEdge("pr:4", "DISCUSSED_IN", "decision:new");
  temporal.supersede("decision:old", "decision:new", "correctness update", sys);
  const t = temporal.evidenceBundle("pr:4", { currentSha: NEW });
  cases.push({ name: "supersession_leaves_default_context", passed: !t.nodes.some((n) => n.id === "decision:old") && t.nodes.some((n) => n.id === "decision:new") });

  const trust = new GraphMemory();
  const claim = trust.upsertNode("claim:1", "Claim", "All tests pass", {}, { writer: "model", verified: true });
  cases.push({ name: "model_cannot_self_verify", passed: !claim.verified && claim.downgraded && authorityClass(claim) === "asserted" });
  return { suite: "regression", passed: cases.every((c) => c.passed), cases, numbers: { cases: cases.length }, thresholds: { allCasesPass: "required" } };
}

export function storageScaleSuite(count = 1500): SuiteReport {
  const sha = "c".repeat(40);
  const g = new GraphMemory();
  g.upsertNode("pr:scale#1", "PullRequest", "Scale fixture", {}, { ...sys, sourceSha: sha });
  const w0 = performance.now();
  for (let i = 0; i < count; i += 1) {
    g.upsertNode(`claim:scale:${i}`, "Claim", `Scale claim ${i} token cache workflow benchmark`, { index: i, body: "engineering evidence ".repeat(8) }, { writer: i % 2 === 0 ? "system" : "model", verified: i % 2 === 0, sourceSha: sha });
    g.addEdge("pr:scale#1", "DISCUSSED_IN", `claim:scale:${i}`, {}, { ...sys, sourceSha: sha });
  }
  const writeMs = performance.now() - w0;
  const s0 = performance.now();
  const found = g.search("token cache workflow", 20);
  const searchMs = performance.now() - s0;
  const b0 = performance.now();
  const bundle = g.evidenceBundle("pr:scale#1", { query: "token cache workflow", currentSha: sha, maxChars: 12_000, depth: 1 });
  const bundleMs = performance.now() - b0;
  const passed = found.length > 0 && bundle.nodes[0]?.id === "pr:scale#1" && bundle.usedChars <= 12_001;
  return { suite: "storage_scale", passed, cases: [{ name: "bounded retrieval at scale", passed }], numbers: { nodesWritten: count + 1, edgesWritten: count, writeMs: Math.round(writeMs), searchMs: Number(searchMs.toFixed(2)), bundleMs: Number(bundleMs.toFixed(2)), bundleChars: bundle.usedChars, bundleNodes: bundle.nodes.length }, thresholds: { bundleCharsMax: 12_001, subjectFirst: true, timingIsObservational: "not a pass rule" } };
}

export function contextEfficiencySuite(minReduction = 0.9): SuiteReport {
  const g = new GraphMemory();
  g.upsertNode("pr:eff", "PullRequest", "Large engineering history", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("gate:current", "Failure", "Build and Test requires approval", { conclusion: "action_required" }, { ...sys, sourceSha: NEW });
  g.addEdge("pr:eff", "BLOCKED_BY", "gate:current", {}, { ...sys, sourceSha: NEW });
  g.upsertNode("run:old", "WorkflowRun", "Old successful validation", { conclusion: "success" }, { ...sys, sourceSha: OLD });
  g.addEdge("pr:eff", "VALIDATED_BY", "run:old", {}, { ...sys, sourceSha: OLD });
  g.upsertNode("decision:old", "Decision", "Use legacy cache policy", {}, { writer: "user", verified: true });
  g.upsertNode("decision:new", "Decision", "Use transactional fail-closed cache policy", {}, { writer: "user", verified: true });
  g.addEdge("pr:eff", "DISCUSSED_IN", "decision:old");
  g.addEdge("pr:eff", "DISCUSSED_IN", "decision:new");
  g.supersede("decision:old", "decision:new", "correctness update", sys);
  for (let i = 0; i < 600; i += 1) {
    g.upsertNode(`claim:history:${i}`, "Claim", `Historical investigation ${i}: ${"diagnostic detail ".repeat(25)}`, { sequence: i, notes: "x".repeat(250) }, { ...sys, sourceSha: OLD });
    g.addEdge("pr:eff", "DISCUSSED_IN", `claim:history:${i}`, {}, { ...sys, sourceSha: OLD });
  }
  const raw = JSON.stringify(g.neighborhood("pr:eff", 2, 5000));
  const bundle = g.evidenceBundle("pr:eff", { query: "what blocks merge and which decision is active?", currentSha: NEW, maxChars: 12_000, depth: 2 });
  const ids = new Set(bundle.nodes.map((n) => n.id));
  const critical = ["pr:eff", "gate:current", "decision:new"].every((id) => ids.has(id));
  const staleMarked = bundle.nodes.some((n) => n.id === "run:old" && n.freshness === "stale");
  const suppressed = bundle.suppressedSuperseded.some((s) => s.id === "decision:old");
  const reduction = 1 - bundle.context.length / raw.length;
  const passed = critical && staleMarked && suppressed && reduction >= minReduction;
  return { suite: "context_efficiency", passed, cases: [{ name: "critical facts retained", passed: critical }, { name: "stale validation marked stale", passed: staleMarked }, { name: "superseded decision suppressed", passed: suppressed }, { name: `reduction >= ${minReduction}`, passed: reduction >= minReduction }], numbers: { rawChars: raw.length, bundleChars: bundle.context.length, reduction: Number(reduction.toFixed(4)), compression: Number((raw.length / bundle.context.length).toFixed(1)) }, thresholds: { minReduction } };
}

/**
 * Soul evaluation (row 2970 "soul evaluation", row 2962): a mounted soul whose required criterion needs verified
 * evidence cannot pass on a model's say-so. The suite checks the same work twice: a pass without evidence is
 * `incomplete`, and the same pass with a verified Test succeeds. The evaluation node stays an unverified model write.
 */
export function soulEvaluationSuite(): SuiteReport {
  const g = new GraphMemory();
  g.upsertNode("project:soul-eval", "Project", "Soul evaluation project", {}, { writer: "system", verified: true, source: "workspace:project" });
  createSoul(g, "engineering", "Engineering judgement");
  publishSoulVersion(g, "engineering", "1.0.0", {
    passThreshold: 0.8,
    modules: [{ id: "evidence", criteria: [{ id: "tests-pass", title: "The tests pass", weight: 3, required: true, evidenceRequired: true, evidenceKinds: ["Test"] }] }],
  });
  mountSoul(g, "project:soul-eval", "engineering", { version: "1.0.0" });
  g.upsertNode("task:soul-eval", "Task", "Ship the change", {}, { writer: "model" });
  const unsupported = evaluateAgainstSoul(g, "task:soul-eval", "project:soul-eval", [{ criterion: "tests-pass", status: "pass", notes: "the model says so" }]);
  g.upsertNode("test:verified", "Test", "unit suite", { conclusion: "success" }, { writer: "system", verified: true, source: "receipt:test", sourceSha: NEW });
  const supported = evaluateAgainstSoul(g, "task:soul-eval", "project:soul-eval", [{ criterion: "tests-pass", status: "pass", evidenceIds: ["test:verified"] }]);
  const persisted = evaluateAgainstSoul(g, "task:soul-eval", "project:soul-eval", [{ criterion: "tests-pass", status: "pass", evidenceIds: ["test:verified"] }], { persist: true });
  const evaluationNode = persisted.id ? g.getNode(persisted.id) : null;
  const cases = [
    { name: "pass without verified evidence is incomplete", passed: unsupported.overallStatus === "incomplete" && unsupported.criteria[0]?.effectiveStatus === "unknown" && unsupported.criteria[0]?.downgradeReasons.includes("verified_evidence_missing") },
    { name: "pass with verified evidence of an allowed kind succeeds", passed: supported.overallStatus === "passed" && supported.criteria[0]?.effectiveStatus === "pass" },
    { name: "a persisted evaluation is a model write and stays unverified", passed: evaluationNode?.kind === "SoulEvaluation" && evaluationNode.verified === false && evaluationNode.writer === "model" },
  ];
  return { suite: "soul_evaluation", passed: cases.every((entry) => entry.passed), cases, numbers: { mountedVersion: "engineering@1.0.0", unsupportedStatus: unsupported.overallStatus, supportedStatus: supported.overallStatus, score: Number(supported.score.toFixed(3)) }, thresholds: { requiredEvidence: "verified Test evidence" } };
}

/** Subset of `gh pr view --json ...` that the live pull request suite needs. */
export interface PullRequestSnapshot { number: number; title: string; headRefOid: string; state: string; mergeStateStatus?: string; statusCheckRollup?: { name?: string; workflowName?: string; status?: string; conclusion?: string; detailsUrl?: string }[]; reviewDecision?: string | null }

export function ingestPullRequest(g: GraphMemory, repo: string, pr: PullRequestSnapshot): string {
  const id = `pr:${repo}#${pr.number}`;
  g.upsertNode(id, "PullRequest", pr.title, { state: pr.state, mergeStateStatus: pr.mergeStateStatus ?? null, reviewDecision: pr.reviewDecision ?? null }, { writer: "system", verified: true, source: `github:${repo}`, sourceSha: pr.headRefOid });
  (pr.statusCheckRollup ?? []).forEach((check, i) => {
    const name = check.workflowName ?? check.name ?? `check-${i}`;
    const ok = check.conclusion === "SUCCESS" || check.conclusion === "success";
    const done = (check.status ?? "").toUpperCase() === "COMPLETED";
    const nodeId = `run:${repo}#${pr.number}:${i}:${name}`;
    g.upsertNode(nodeId, done && ok ? "WorkflowRun" : "Failure", name, { status: check.status ?? null, conclusion: ok ? "success" : (check.conclusion ?? "pending").toLowerCase() }, { writer: "system", verified: true, source: check.detailsUrl ?? `github:${repo}`, sourceSha: pr.headRefOid });
    g.addEdge(id, done && ok ? "VALIDATED_BY" : "BLOCKED_BY", nodeId, {}, { writer: "system", verified: true, sourceSha: pr.headRefOid });
  });
  return id;
}

export function livePullRequestSuite(repo: string, pr: PullRequestSnapshot, olderHeadSha: string): SuiteReport {
  const g = new GraphMemory();
  const id = ingestPullRequest(g, repo, pr);
  // A receipt recorded at a previous head must show up as stale, never as current validation.
  g.upsertNode("run:previous-head", "WorkflowRun", "Run at the previous head", { conclusion: "success" }, { writer: "system", verified: true, sourceSha: olderHeadSha });
  g.addEdge(id, "VALIDATED_BY", "run:previous-head", {}, { writer: "system", verified: true, sourceSha: olderHeadSha });
  const bundle = g.evidenceBundle(id, { query: "what is current, what is stale, and what blocks merge?", currentSha: pr.headRefOid, maxChars: 12_000, depth: 3 });
  const stale = bundle.nodes.filter((n) => n.freshness === "stale").map((n) => n.id);
  const current = g.currentValidation(id, pr.headRefOid);
  const blockers = bundle.nodes.filter((n) => n.kind === "Failure").length;
  const passed = bundle.nodes[0]?.id === id && stale.includes("run:previous-head") && !current.some((n) => n.id === "run:previous-head") && bundle.usedChars <= 12_001;
  return { suite: "live_pull_request", passed, cases: [{ name: "subject first, previous-head receipt stale and not current", passed }], numbers: { repo, pullRequest: pr.number, headSha: pr.headRefOid.slice(0, 12), checks: pr.statusCheckRollup?.length ?? 0, currentValidations: current.length, blockers, stale: stale.length, bundleChars: bundle.usedChars }, thresholds: { subjectFirst: true, bundleCharsMax: 12_001 } };
}
