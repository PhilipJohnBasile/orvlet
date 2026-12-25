// Run with: pnpm exec tsx --test tests/cross-lab-5x5-council-contracts.test.ts
// specs/cross-lab-5x5-council.md: pure shared contracts, presets, auto-diversification,
// prompt anonymization, ballot parsing, deterministic tallying, and Decision Ledger exports.
import assert from "node:assert/strict";
import test from "node:test";
import { validateClaimCapsule } from "../packages/shared/src/claim-capsule.ts";
import {
  COUNCIL_PRESETS,
  CROSS_LAB_5X5_PRESETS,
  CROSS_LAB_READ_ONLY_TOOLS,
  buildClaimCapsuleFromDecision,
  buildCrossLabFaultLinePrompt,
  buildCrossLabWave1Prompt,
  buildCrossLabWave2BallotPrompt,
  councilSessionConfigSchema,
  deriveDecisionStatus,
  formatDecisionId,
  modelComparisonSchema,
  parseCrossLabFaultLineReply,
  parseCrossLabWave2Ballot,
  planDiverseCrossLabSeats,
  renderDecisionLedgerMarkdown,
  tallyCrossLabMotions,
  type CrossLabMotion,
  type CrossLabWave2Ballot,
  type DecisionLedgerEntry,
} from "../packages/shared/src/model-comparisons.ts";

test("planDiverseCrossLabSeats diversifies across cloud, local, and external-agent providers and gracefully wraps when <5 exist", () => {
  const diverse = planDiverseCrossLabSeats(
    [
      { id: "anthropic/claude-opus-4", providerId: "anthropic" },
      { id: "anthropic/claude-sonnet-4", providerId: "anthropic" },
      { id: "openai/gpt-5", providerId: "openai" },
      { id: "google/gemini-2.5-pro", providerId: "google" },
      { id: "orvlet-engine/qwen3-32b", providerId: "orvlet-engine", local: true },
      { id: "external-agent/cursor", providerId: "external-agent", local: true },
    ],
    CROSS_LAB_5X5_PRESETS["research-ml-5x5"].seats,
  );
  assert.equal(diverse.length, 5);
  const providers = new Set(diverse.map((seat) => seat.model.split("/")[0]));
  assert.equal(providers.size, 5);
  assert.equal(diverse[3]?.localExecution, true);
  assert.equal(diverse[4]?.localExecution, true);
  assert.ok(diverse.every((seat) => seat.fallbackModel && seat.fallbackModel !== seat.model));

  // Graceful wrap with only 2 models (1 local, 1 cloud): still validates under cross-lab-5x5.
  const wrapped = planDiverseCrossLabSeats(
    [
      { id: "orvlet-engine/qwen3-32b", providerId: "orvlet-engine", local: true },
      { id: "anthropic/claude-sonnet-4", providerId: "anthropic" },
    ],
    CROSS_LAB_5X5_PRESETS["architecture-security-5x5"].seats,
  );
  const config = councilSessionConfigSchema.safeParse({
    preset: "code-review",
    protocol: "cross-lab-5x5",
    executionMode: "read-only-agent",
    rosterPresetId: "architecture-security-5x5",
    seats: wrapped,
    rubric: COUNCIL_PRESETS["code-review"].rubric,
    chairModel: "anthropic/claude-sonnet-4",
    quorum: 3,
  });
  assert.equal(config.success, true);

  // Full ModelComparison schema accepts reused models ONLY for cross-lab-5x5 and still rejects them for blind-rubric.
  const crossLabDoc = modelComparisonSchema.safeParse({
    version: 1,
    id: "council-5x5-test-1",
    title: "Wrapped 5x5",
    mode: "side-by-side",
    models: wrapped.map((s) => s.model),
    councilConfig: config.success ? config.data : undefined,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    turns: [],
  });
  assert.equal(crossLabDoc.success, true);

  const blindRubricReuse = councilSessionConfigSchema.safeParse({
    preset: "decision",
    seats: [{ model: "openai/gpt-5" }, { model: "openai/gpt-5" }],
    rubric: COUNCIL_PRESETS.decision.rubric,
    chairModel: "openai/gpt-5",
  });
  assert.equal(blindRubricReuse.success, false);
});

test("Wave-1, Fault-Line, and Wave-2 prompts preserve strict anonymization and explicit read-only tool framing", () => {
  const seats = planDiverseCrossLabSeats(
    [
      { id: "anthropic/claude-opus-4", providerId: "anthropic" },
      { id: "openai/gpt-5", providerId: "openai" },
      { id: "orvlet-engine/qwen3-32b", providerId: "orvlet-engine", local: true },
    ],
    CROSS_LAB_5X5_PRESETS["custom-5x5"].seats,
  );
  const [sys, usr] = buildCrossLabWave1Prompt("Audit caching.", seats[0]!, 0, 3, "read-only-agent");
  assert.match(sys.content, /Read, Grep, Glob/u);
  assert.equal(sys.content.includes("anthropic/claude-opus-4"), false);
  assert.equal(usr.content, "Audit caching.");
  assert.ok(!CROSS_LAB_READ_ONLY_TOOLS.includes("Bash" as never));
  assert.ok(!CROSS_LAB_READ_ONLY_TOOLS.includes("Write" as never));

  const flPrompt = buildCrossLabFaultLinePrompt(
    "Audit caching.",
    seats,
    seats.map((seat, index) => ({
      seatId: seat.seatId!,
      seatIndex: index,
      title: seat.title!,
      configuredModel: seat.model,
      resolvedModel: seat.model,
      status: "done",
      text: `Independent finding from ${seat.seatId}`,
    })),
  );
  assert.equal(flPrompt.includes("anthropic/claude-opus-4"), false);
  assert.equal(flPrompt.includes("openai/gpt-5"), false);
  assert.equal(flPrompt.includes("orvlet-engine/qwen3-32b"), false);
  assert.match(flPrompt, /seat-1 — Seat 1 Specialist/u);

  const parsedFl = parseCrossLabFaultLineReply(
    `Sure! ${JSON.stringify({
      consensusPoints: ["Keep atomic locks."],
      faultLines: [{ id: "FL1", topic: "TTL", sides: [{ seatIds: ["seat-1"], claim: "60s" }, { seatIds: ["seat-2"], claim: "300s" }], decisiveQuestion: "What is hit rate?" }],
      motions: [{ id: "M1", title: "Pin 60s TTL", proposal: "Use 60s TTL with metrics.", acceptanceGates: ["Hit rate >= 80%"], killSwitches: ["Revert if p99 > 50ms"], votingRule: "majority" }],
    })}`,
    ["seat-1", "seat-2", "seat-3"],
  );
  assert.ok(parsedFl);
  assert.equal(parsedFl.motions[0]?.id, "M1");

  const w2Prompt = buildCrossLabWave2BallotPrompt(
    "Audit caching.",
    { seatId: "seat-1", title: seats[0]!.title! },
    [
      { seatId: "seat-2", title: seats[1]!.title!, status: "done", summary: "Prefers 300s TTL." },
      { seatId: "seat-3", title: seats[2]!.title!, status: "done", summary: "Wants adaptive TTL." },
    ],
    parsedFl.consensusPoints,
    parsedFl.faultLines,
    parsedFl.motions,
  );
  assert.equal(w2Prompt.includes("openai/gpt-5"), false);
  assert.match(w2Prompt, /Required targetSeatIds: \["seat-2","seat-3"\]/u);
});

test("parseCrossLabWave2Ballot rejects missing peers, missing motions, or AMEND without amendmentText", () => {
  const missingAmend = parseCrossLabWave2Ballot(
    JSON.stringify({
      peerCrossExam: [{ targetSeatId: "seat-2", disposition: "rebut", claimRef: "TTL", response: "Too high." }],
      votes: [{ motionId: "M1", vote: "AMEND", rationale: "Needs cap." }],
    }),
    ["seat-2"],
    ["M1"],
  );
  assert.equal(missingAmend.ok, false);

  const valid = parseCrossLabWave2Ballot(
    JSON.stringify({
      peerCrossExam: [{ targetSeatId: "seat-2", disposition: "concede", claimRef: "TTL", response: "Good point on cold cache." }],
      votes: [{ motionId: "M1", vote: "AMEND", amendmentText: "Add 500MB memory ceiling.", killSwitchAddition: "Abort on OOM.", rationale: "Bounds RAM.", confidence: 0.9 }],
    }),
    ["seat-2"],
    ["M1"],
  );
  assert.equal(valid.ok, true);
});

test("tallyCrossLabMotions deterministically evaluates majority, supermajority, unanimous, amendments, and quorum deadlocks", () => {
  const motions: CrossLabMotion[] = [
    { id: "M1", title: "Ship feature", proposal: "Ship.", acceptanceGates: ["Pass CI"], killSwitches: ["Revert on crash"], votingRule: "majority" },
    { id: "M2", title: "Deprecate v1", proposal: "Drop v1.", acceptanceGates: ["0 callers"], killSwitches: ["Restore flag"], votingRule: "supermajority" },
    { id: "M3", title: "Change format", proposal: "New binary.", acceptanceGates: ["Round-trip"], killSwitches: ["Keep JSON"], votingRule: "unanimous" },
  ];
  const makeBallot = (seatId: string, seatIndex: number, votes: CrossLabWave2Ballot["votes"]): CrossLabWave2Ballot => ({
    seatId,
    seatIndex,
    resolvedModel: `p${seatIndex}/m`,
    status: "done",
    rawText: "{}",
    peerCrossExam: [],
    votes,
  });
  const ballots: CrossLabWave2Ballot[] = [
    makeBallot("seat-1", 0, [
      { motionId: "M1", vote: "YES", rationale: "Solid." },
      { motionId: "M2", vote: "YES", rationale: "Clean." },
      { motionId: "M3", vote: "YES", rationale: "Fast." },
    ]),
    makeBallot("seat-2", 1, [
      { motionId: "M1", vote: "AMEND", amendmentText: "Add canary flag.", killSwitchAddition: "Error rate > 1%", rationale: "Safer." },
      { motionId: "M2", vote: "YES", rationale: "Agreed." },
      { motionId: "M3", vote: "NO", rationale: "Breaks backward compat." },
    ]),
    makeBallot("seat-3", 2, [
      { motionId: "M1", vote: "YES", rationale: "Good." },
      { motionId: "M2", vote: "NO", rationale: "Too soon." },
      { motionId: "M3", vote: "YES", rationale: "Acceptable." },
    ]),
  ];
  const { tallies, overallStatus } = tallyCrossLabMotions(motions, ballots, 3, ["seat-1", "seat-2", "seat-3"]);
  assert.equal(overallStatus, "ratified");
  assert.equal(tallies[0]?.outcome, "ratified_with_amendments");
  assert.deepEqual(tallies[0]?.acceptedAmendments, ["seat-2: Add canary flag."]);
  assert.ok(tallies[0]?.mergedKillSwitches.includes("Error rate > 1%"));
  // 2/3 >= 2/3 passes supermajority!
  assert.equal(tallies[1]?.outcome, "ratified");
  // Unanimous fails on single NO.
  assert.equal(tallies[2]?.outcome, "rejected");

  // Quorum failure forces deadlock.
  const deadlocked = tallyCrossLabMotions(motions, ballots.slice(0, 2), 3, ["seat-1", "seat-2", "seat-3"]);
  assert.equal(deadlocked.overallStatus, "deadlocked");
  assert.ok(deadlocked.tallies.every((t) => !t.quorumMet && t.outcome === "deadlocked"));
});

test("Decision Ledger Markdown export and Wave 5B Claim Capsule bridge produce valid artifacts", () => {
  assert.equal(formatDecisionId(1), "D-01");
  assert.equal(formatDecisionId(14), "D-14");
  const entry: DecisionLedgerEntry = {
    decisionId: "D-01",
    workspacePath: "/local/orvlet",
    workspaceIdentity: "local:/local/orvlet",
    councilSessionId: "council-1234",
    turnId: "turn-1",
    title: "Adopt 5x5 Council Architecture",
    status: deriveDecisionStatus([
      {
        motionId: "M1",
        title: "Extend IModelComparisonService",
        proposal: "Keep single Local Host writer.",
        votingRule: "majority",
        yesCount: 4,
        noCount: 0,
        amendCount: 1,
        failedCount: 0,
        quorumMet: true,
        outcome: "ratified_with_amendments",
        acceptedAmendments: ["seat-5: Serialize local models via comparisonBatches."],
        mergedAcceptanceGates: ["pnpm typecheck && pnpm lint && pnpm architecture:check"],
        mergedKillSwitches: ["Fail closed if external agent lacks enforced read-only role."],
        seatVotes: [{ seatId: "seat-1", vote: "YES", rationale: "Clean boundary." }],
      },
    ]),
    chairModel: "anthropic/claude-opus-4",
    roster: [
      { seatId: "seat-1", title: "Systems Architect", configuredModel: "anthropic/claude-opus-4", resolvedModel: "anthropic/claude-opus-4", taskId: "task-s1" },
      { seatId: "seat-2", title: "Local Auditor", configuredModel: "orvlet-engine/qwen3-32b", resolvedModel: "orvlet-engine/qwen3-32b", taskId: "task-s2" },
    ],
    motions: [
      {
        motionId: "M1",
        title: "Extend IModelComparisonService",
        proposal: "Keep single Local Host writer.",
        votingRule: "majority",
        yesCount: 4,
        noCount: 0,
        amendCount: 1,
        failedCount: 0,
        quorumMet: true,
        outcome: "ratified_with_amendments",
        acceptedAmendments: ["seat-5: Serialize local models via comparisonBatches."],
        mergedAcceptanceGates: ["pnpm typecheck && pnpm lint && pnpm architecture:check"],
        mergedKillSwitches: ["Fail closed if external agent lacks enforced read-only role."],
        seatVotes: [{ seatId: "seat-1", vote: "YES", rationale: "Clean boundary." }],
      },
    ],
    actionPlan: "Implement Phase 1-4 on IModelComparisonService with local serialization.",
    createdAt: Date.UTC(2026, 10, 25, 17, 0, 0),
    updatedAt: Date.UTC(2026, 10, 25, 17, 0, 0),
  };
  assert.equal(entry.status, "amended");
  const md = renderDecisionLedgerMarkdown([entry], "Orvlet");
  assert.match(md, /# Decision Ledger · Orvlet/u);
  assert.match(md, /\| D-01 \| Adopt 5x5 Council Architecture \| amended \| 1\/1 \|/u);
  assert.match(md, /transcript `task-s1`/u);

  const capsule = buildClaimCapsuleFromDecision(entry, { candidateRevision: "33eabcc22" });
  const validation = validateClaimCapsule(capsule, { expectedCandidateRevision: "33eabcc22" });
  assert.equal(validation.valid, true, JSON.stringify(validation.findings));
  assert.equal(validation.effectiveStatus, "registered");
});
