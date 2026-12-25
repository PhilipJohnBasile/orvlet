// Run with: pnpm exec tsx --test tests/cross-lab-5x5-council-host.test.ts
// specs/cross-lab-5x5-council.md: Local Host two-wave 5x5 Cross-Lab Council orchestration,
// read-only seat isolation (cloud + local models + local external agents), comparisonBatches
// serialization, Wave-1 -> Wave-2 taskId reuse, fallback, schema repair, single-seat retry,
// and atomic Decision Ledger (D-NN) persistence.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Emitter } from "../packages/rpc/src/index.ts";
import { validateClaimCapsule } from "../packages/shared/src/claim-capsule.ts";
import {
  COUNCIL_PRESETS,
  CROSS_LAB_5X5_PRESETS,
  CROSS_LAB_READ_ONLY_TOOLS,
  planDiverseCrossLabSeats,
  type CouncilSessionConfig,
} from "../packages/shared/src/model-comparisons.ts";
import type { OrvletTaskTerminalOutcome } from "../packages/services/src/session/orvletTaskService.ts";
import { createModelComparisonService } from "../packages/services/src/model-comparisons/modelComparisonService.ts";
import {
  createReadOnlyCouncilSeatRunner,
  type ReadOnlyCouncilTaskPort,
} from "../packages/services/src/model-comparisons/readOnlyCouncilSeatRunner.ts";

const WORKSPACE = { workspacePath: "/local/orvlet-council", workspaceIdentity: "local:/local/orvlet-council" };

function createFakeTaskRuntime(handlers: {
  onPrompt: (input: {
    taskId: string;
    createParams: Parameters<ReadOnlyCouncilTaskPort["createTask"]>[0];
    prompt: string;
    turnIndex: number;
  }) => Promise<string>;
}) {
  let seq = 0;
  const emitters = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const createdCalls: Array<{ taskId: string; params: Parameters<ReadOnlyCouncilTaskPort["createTask"]>[0] }> = [];
  const promptHistory = new Map<string, Array<{ role: "user" | "assistant"; content: string }>>();
  const stoppedTasks: string[] = [];

  const tasks: ReadOnlyCouncilTaskPort = {
    async createTask(params) {
      const taskId = `task-seat-${++seq}`;
      createdCalls.push({ taskId, params });
      promptHistory.set(taskId, []);
      return { taskId, reused: false } as Awaited<ReturnType<ReadOnlyCouncilTaskPort["createTask"]>>;
    },
    async sendPrompt(params) {
      const history = promptHistory.get(params.taskId);
      const createCall = createdCalls.find((c) => c.taskId === params.taskId);
      assert.ok(history && createCall, `Unknown taskId ${params.taskId}`);
      const turnIndex = history.filter((m) => m.role === "user").length + 1;
      history.push({ role: "user", content: params.content });
      const emitter = emitters.get(params.taskId);
      queueMicrotask(async () => {
        try {
          const reply = await handlers.onPrompt({
            taskId: params.taskId,
            createParams: createCall.params,
            prompt: params.content,
            turnIndex,
          });
          history.push({ role: "assistant", content: reply });
          emitter?.fire({
            taskId: params.taskId,
            inputId: params.traceId,
            workspacePath: params.workspacePath ?? createCall.params.workspacePath,
            workspaceIdentity: params.workspaceIdentity ?? createCall.params.workspaceIdentity,
            outcome: "succeeded",
          });
        } catch (error) {
          emitter?.fire({
            taskId: params.taskId,
            inputId: params.traceId,
            workspacePath: params.workspacePath ?? createCall.params.workspacePath,
            workspaceIdentity: params.workspaceIdentity ?? createCall.params.workspaceIdentity,
            outcome: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    },
    async getTaskSnapshot(params) {
      const history = promptHistory.get(params.taskId);
      if (!history) return null;
      return {
        messages: history.map((m, idx) => ({ id: `m-${idx}`, role: m.role, content: m.content })),
      } as unknown as Awaited<ReturnType<ReadOnlyCouncilTaskPort["getTaskSnapshot"]>>;
    },
    async stopGeneration(params) {
      stoppedTasks.push(params.taskId);
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = emitters.get(taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletTaskTerminalOutcome>();
        emitters.set(taskId, emitter);
      }
      return emitter.event;
    },
  };

  return { tasks, createdCalls, promptHistory, stoppedTasks };
}

test("5x5 Cross-Lab Council runs read-only Wave 1 (serializing local models & local agents), pauses for ballot review, reuses exact Wave-1 taskIds in Wave 2, and ratifies D-01", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "cross-lab-host-"));
  const ledgerDir = await mkdtemp(join(tmpdir(), "cross-lab-ledger-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ledgerDir, { recursive: true, force: true });
  });

  // Track active local concurrency to prove local models + local external agents never overlap!
  let activeLocal = 0;
  let maxLocalConcurrency = 0;
  let repairTriggered = false;

  const runtime = createFakeTaskRuntime({
    async onPrompt({ taskId, createParams, prompt, turnIndex }) {
      const isExternal = Boolean(createParams.externalAgent);
      const modelId = isExternal
        ? `external-agent/${createParams.externalAgent!.agentId}`
        : `${createParams.modelSelection!.providerId}/${createParams.modelSelection!.modelId}`;
      const isLocal = modelId.startsWith("orvlet-engine/") || modelId.startsWith("ollama/") || isExternal;
      if (isLocal) {
        activeLocal += 1;
        maxLocalConcurrency = Math.max(maxLocalConcurrency, activeLocal);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeLocal -= 1;
      }

      // Verify strict read-only tool allowlist & plan mode on every single seat!
      assert.equal(createParams.mode, "plan");
      assert.deepEqual(createParams.toolAllowlist, [...CROSS_LAB_READ_ONLY_TOOLS]);
      if (isExternal) {
        assert.equal(createParams.externalAgent?.executionRole, "read-only");
      }

      if (turnIndex === 1) {
        return `Thesis from ${taskId}: inspected packages/services/src/model-comparisons/modelComparisonService.ts:234. Risk: local contention without batching.`;
      }
      // On Wave 2, extract required peer IDs and motion IDs from prompt.
      const peerMatch = /Required targetSeatIds: (\[[^\]]+\])/u.exec(prompt);
      const motionMatch = /Required motionIds: (\[[^\]]+\])/u.exec(prompt);
      const peers: string[] = peerMatch ? JSON.parse(peerMatch[1]!) : [];
      const motions: string[] = motionMatch ? JSON.parse(motionMatch[1]!) : [];

      // Simulate one malformed Wave-2 reply on seat-2 to verify 1-shot schema repair retry!
      if (taskId === "task-seat-2" && turnIndex === 2 && !repairTriggered) {
        repairTriggered = true;
        return "I agree with everything but forgot JSON formatting!";
      }
      return JSON.stringify({
        peerCrossExam: peers.map((targetSeatId) => ({
          targetSeatId,
          disposition: targetSeatId === "seat-5" ? "amend" : "agree",
          claimRef: "local serialization",
          response: `Verified in ${taskId} against modelComparisonService.ts.`,
        })),
        votes: motions.map((motionId) => ({
          motionId,
          vote: taskId === "task-seat-4" ? "AMEND" : "YES",
          ...(taskId === "task-seat-4" ? { amendmentText: "Add hardware guard receipt.", killSwitchAddition: "Abort on Metal OOM." } : {}),
          rationale: "Backed by inspected files.",
          confidence: 0.9,
        })),
      });
    },
  });

  const seatRunner = createReadOnlyCouncilSeatRunner({
    tasks: runtime.tasks,
    agents: {
      listAgents: async () => ({
        agents: [
          { id: "cursor", title: "Cursor", installed: true, protocol: "cursor-local", source: "builtIn", installHint: "", env: [] },
          { id: "codex", title: "Codex", installed: true, protocol: "codex-app-server", source: "builtIn", installHint: "", env: [] },
        ],
      }) as Awaited<ReturnType<NonNullable<Parameters<typeof createReadOnlyCouncilSeatRunner>[0]["agents"]>["listAgents"]>>,
    },
  });

  const service = createModelComparisonService({
    dir,
    decisionLedgerDir: ledgerDir,
    readOnlySeatRunner: seatRunner,
    isLocalModel: (model) => model.startsWith("orvlet-engine/") || model.startsWith("ollama/"),
    generateText: async ({ messages }) => {
      const content = messages.map((m) => m.content).join("\n");
      if (content.includes("Distill consensus points")) {
        return {
          text: JSON.stringify({
            consensusPoints: ["Serialize local models and agents via comparisonBatches."],
            faultLines: [{
              id: "FL1",
              topic: "External agents",
              sides: [
                { seatIds: ["seat-1", "seat-2"], claim: "Allow enforced read-only agents only." },
                { seatIds: ["seat-5"], claim: "Fail closed with clear guidance." },
              ],
              decisiveQuestion: "How do non-read-only external CLIs behave?",
            }],
            motions: [{
              id: "M1",
              title: "Serialize local council seats",
              proposal: "Route all council seats through comparisonBatches.",
              acceptanceGates: ["maxLocalConcurrency === 1"],
              killSwitches: ["Revert if cloud latency regresses"],
              votingRule: "majority",
            }],
          }),
        };
      }
      return { text: "1. Ship comparisonBatches fix.\n2. Enforce read-only allowlist.\n3. Record D-01." };
    },
  });
  t.after(() => service.disposeAll());

  const seats = planDiverseCrossLabSeats(
    [
      { id: "anthropic/claude-opus-4", providerId: "anthropic" },
      { id: "openai/gpt-5", providerId: "openai" },
      { id: "orvlet-engine/qwen3-32b", providerId: "orvlet-engine", local: true },
      { id: "ollama/llama3-70b", providerId: "ollama", local: true },
      { id: "external-agent/cursor", providerId: "external-agent", local: true },
    ],
    CROSS_LAB_5X5_PRESETS["architecture-security-5x5"].seats,
  );
  const config: CouncilSessionConfig = {
    preset: "code-review",
    protocol: "cross-lab-5x5",
    executionMode: "read-only-agent",
    rosterPresetId: "architecture-security-5x5",
    seats,
    rubric: COUNCIL_PRESETS["code-review"].rubric,
    chairModel: "anthropic/claude-opus-4",
    quorum: 3,
    autoAdvanceWave2: false,
  };

  const created = await service.createComparison({
    mode: "side-by-side",
    models: seats.map((s) => s.model),
    title: "Local + Cloud 5x5 Architecture Audit",
    config,
  });
  await service.sendPrompt({ ...WORKSPACE, comparisonId: created.id, prompt: "Audit local council scheduling." });
  await service.whenIdle(created.id);

  // Must pause at awaiting_ballot_approval with 5 created tasks (one per seat).
  const afterWave1 = await service.getComparison({ comparisonId: created.id });
  const turn = afterWave1?.turns[0];
  assert.equal(turn?.crossLab5x5?.stage, "awaiting_ballot_approval");
  assert.equal(runtime.createdCalls.length, 5);
  assert.equal(maxLocalConcurrency, 1, "Local models and local agents must never execute concurrently");
  assert.equal(turn?.crossLab5x5?.wave1.filter((s) => s.status === "done").length, 5);
  assert.ok(turn?.crossLab5x5?.wave1[0]?.filesInspected?.includes("packages/services/src/model-comparisons/modelComparisonService.ts"));

  // User edits / adds motion M2 before launching Wave 2.
  const approvedMotions = [
    ...(turn?.crossLab5x5?.faultLineSynthesis?.motions ?? []),
    {
      id: "M2",
      title: "Fail closed for non-read-only external CLIs",
      proposal: "Reject external agents without enforced read-only role.",
      acceptanceGates: ["Unit test proves fail-closed error"],
      killSwitches: ["None"],
      votingRule: "supermajority" as const,
    },
  ];
  await service.approveCrossLabBallot({
    ...WORKSPACE,
    comparisonId: created.id,
    turnId: turn!.id,
    motions: approvedMotions,
  });
  await service.whenIdle(created.id);

  // Wave 2 MUST reuse the exact same 5 Wave-1 taskIds (zero new tasks created!).
  assert.equal(runtime.createdCalls.length, 5, "Wave 2 must reuse existing Wave-1 seat tasks");
  assert.equal(repairTriggered, true, "Malformed ballot must trigger 1 deterministic schema repair retry");
  assert.equal(maxLocalConcurrency, 1);

  const settled = await service.getComparison({ comparisonId: created.id });
  const settledState = settled?.turns[0]?.crossLab5x5;
  assert.equal(settledState?.stage, "ratified");
  assert.equal(settledState?.wave2?.filter((b) => b.status === "done").length, 5);
  assert.equal(settledState?.wave2?.find((b) => b.seatId === "seat-2")?.retriedSchemaRepair, true);
  assert.equal(settledState?.ratification?.motionTallies.length, 2);
  assert.equal(settledState?.ratification?.motionTallies[0]?.outcome, "ratified_with_amendments");
  assert.ok(settledState?.ratification?.telemetry?.effectiveVotes);

  // Ratify into workspace Decision Ledger -> allocates D-01 and stamps turn!
  const d1 = await service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId: turn!.id });
  assert.equal(d1.decisionId, "D-01");
  assert.equal(d1.status, "amended");
  assert.equal(d1.roster.length, 5);
  assert.ok(d1.roster.every((r) => Boolean(r.taskId)));

  const list = await service.listDecisions(WORKSPACE);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.decisionId, "D-01");

  // Export Markdown + Wave 5B Claim Capsule!
  const { markdown } = await service.exportDecisionLedgerMarkdown(WORKSPACE);
  assert.match(markdown, /D-01/u);
  const capsule = await service.exportDecisionClaimCapsule({ ...WORKSPACE, decisionId: "D-01", candidateRevision: "abc123" });
  assert.equal(validateClaimCapsule(capsule, { expectedCandidateRevision: "abc123" }).valid, true);

  // Summary carries councilProtocol & latestDecisionId!
  const summaries = await service.listComparisons();
  assert.equal(summaries[0]?.councilProtocol, "cross-lab-5x5");
  assert.equal(summaries[0]?.latestDecisionId, "D-01");
});

test("Read-only external agent without enforced read-only role fails closed and triggers transparent fallback model", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "cross-lab-fallback-"));
  const ledgerDir = await mkdtemp(join(tmpdir(), "cross-lab-fallback-ledger-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ledgerDir, { recursive: true, force: true });
  });

  const runtime = createFakeTaskRuntime({
    async onPrompt({ createParams }) {
      return `Verified fallback execution via ${createParams.modelSelection?.providerId}/${createParams.modelSelection?.modelId}`;
    },
  });
  const seatRunner = createReadOnlyCouncilSeatRunner({
    tasks: runtime.tasks,
    agents: {
      listAgents: async () => ({
        agents: [
          { id: "codex", title: "Codex", installed: true, protocol: "codex-app-server", source: "builtIn", installHint: "", env: [] },
        ],
      }) as Awaited<ReturnType<NonNullable<Parameters<typeof createReadOnlyCouncilSeatRunner>[0]["agents"]>["listAgents"]>>,
    },
  });

  const service = createModelComparisonService({
    dir,
    decisionLedgerDir: ledgerDir,
    readOnlySeatRunner: seatRunner,
    generateText: async () => ({
      text: JSON.stringify({
        consensusPoints: ["Fallback succeeded."],
        faultLines: [],
        motions: [{ id: "M1", title: "Confirm fallback", proposal: "Use local fallback.", acceptanceGates: ["Pass"], killSwitches: ["Stop"], votingRule: "majority" }],
      }),
    }),
  });
  t.after(() => service.disposeAll());

  const config: CouncilSessionConfig = {
    preset: "decision",
    protocol: "cross-lab-5x5",
    executionMode: "read-only-agent",
    seats: [
      { seatId: "seat-1", title: "Primary CLI", model: "external-agent/codex", fallbackModel: "orvlet-engine/qwen3-8b" },
      { seatId: "seat-2", title: "Local Peer", model: "orvlet-engine/qwen3-32b", localExecution: true },
    ],
    rubric: COUNCIL_PRESETS.decision.rubric,
    chairModel: "orvlet-engine/qwen3-32b",
    quorum: 2,
    autoAdvanceWave2: false,
  };
  const created = await service.createComparison({
    mode: "side-by-side",
    models: config.seats.map((s) => s.model),
    config,
  });
  await service.sendPrompt({ ...WORKSPACE, comparisonId: created.id, prompt: "Test fail-closed fallback." });
  await service.whenIdle(created.id);

  const view = await service.getComparison({ comparisonId: created.id });
  const seat1 = view?.turns[0]?.crossLab5x5?.wave1[0];
  assert.equal(seat1?.status, "done");
  assert.equal(seat1?.configuredModel, "external-agent/codex");
  assert.equal(seat1?.resolvedModel, "orvlet-engine/qwen3-8b");
  assert.equal(seat1?.usedFallback, true);
});

test("single-seat Wave-2 retry recovers an invalid_ballot seat without re-running healthy peers and supersedeDecision links D-01 -> D-02", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "cross-lab-retry-"));
  const ledgerDir = await mkdtemp(join(tmpdir(), "cross-lab-retry-ledger-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ledgerDir, { recursive: true, force: true });
  });

  let seat2Wave2Calls = 0;
  let seat1Wave2Calls = 0;
  const service = createModelComparisonService({
    dir,
    decisionLedgerDir: ledgerDir,
    generateText: async ({ messages, selection }) => {
      const joined = messages.map((m) => m.content).join("\n");
      if (joined.includes("Distill consensus points")) {
        return {
          text: JSON.stringify({
            consensusPoints: ["Validate recovery."],
            faultLines: [],
            motions: [{ id: "M1", title: "Recover invalid ballot", proposal: "Allow single-seat retry.", acceptanceGates: ["Pass"], killSwitches: ["Stop"], votingRule: "majority" }],
          }),
        };
      }
      if (joined.includes("STRICT RULE: The motion tallies below are final")) {
        return { text: "Ratified after single-seat retry." };
      }
      if (joined.includes("Wave 2 — Cross-Examination") || joined.includes("Your Wave-2 JSON ballot could not be parsed")) {
        if (selection.modelId === "m1") {
          seat1Wave2Calls += 1;
          return {
            text: JSON.stringify({
              peerCrossExam: [{ targetSeatId: "seat-2", disposition: "agree", claimRef: "Retry", response: "Agreed." }],
              votes: [{ motionId: "M1", vote: "YES", rationale: "Clean." }],
            }),
          };
        }
        seat2Wave2Calls += 1;
        // Fail both initial Wave-2 attempt AND 1-shot repair so seat-2 lands in invalid_ballot; succeed on explicit retryCrossLabSeat!
        if (seat2Wave2Calls <= 2) return { text: "Not JSON at all" };
        return {
          text: JSON.stringify({
            peerCrossExam: [{ targetSeatId: "seat-1", disposition: "agree", claimRef: "Retry", response: "Recovered cleanly." }],
            votes: [{ motionId: "M1", vote: "YES", rationale: "Recovered." }],
          }),
        };
      }
      return { text: `Wave 1 output from ${selection.modelId}` };
    },
  });
  t.after(() => service.disposeAll());

  const config: CouncilSessionConfig = {
    preset: "decision",
    protocol: "cross-lab-5x5",
    executionMode: "text-only",
    seats: [
      { seatId: "seat-1", title: "Architect", model: "local/m1", localExecution: true },
      { seatId: "seat-2", title: "Auditor", model: "local/m2", localExecution: true },
    ],
    rubric: COUNCIL_PRESETS.decision.rubric,
    chairModel: "local/m1",
    quorum: 2,
    autoAdvanceWave2: true,
  };
  const created = await service.createComparison({ mode: "side-by-side", models: ["local/m1", "local/m2"], title: "Retry test", config });
  await service.sendPrompt({ ...WORKSPACE, comparisonId: created.id, prompt: "Test single-seat Wave-2 retry." });
  await service.whenIdle(created.id);

  const beforeRetry = await service.getComparison({ comparisonId: created.id });
  const turnId = beforeRetry!.turns[0]!.id;
  assert.equal(beforeRetry?.turns[0]?.crossLab5x5?.stage, "deadlocked");
  assert.equal(beforeRetry?.turns[0]?.crossLab5x5?.wave2?.find((b) => b.seatId === "seat-2")?.status, "invalid_ballot");
  assert.equal(seat1Wave2Calls, 1);

  // Retry ONLY seat-2 -> seat-1 must NOT be re-invoked!
  await service.retryCrossLabSeat({ ...WORKSPACE, comparisonId: created.id, turnId, wave: 2, seatId: "seat-2" });
  await service.whenIdle(created.id);
  assert.equal(seat1Wave2Calls, 1, "Healthy seat-1 must not be re-run during single-seat retry");
  const afterRetry = await service.getComparison({ comparisonId: created.id });
  assert.equal(afterRetry?.turns[0]?.crossLab5x5?.stage, "ratified");
  assert.equal(afterRetry?.turns[0]?.crossLab5x5?.wave2?.find((b) => b.seatId === "seat-2")?.status, "done");

  // Record D-01, run a second turn -> D-02 superseding D-01!
  const d1 = await service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId });
  assert.equal(d1.decisionId, "D-01");
  await service.sendPrompt({ ...WORKSPACE, comparisonId: created.id, prompt: "Second turn." });
  await service.whenIdle(created.id);
  const turn2Id = (await service.getComparison({ comparisonId: created.id }))!.turns[1]!.id;
  const d2 = await service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId: turn2Id });
  assert.equal(d2.decisionId, "D-02");
  const superseded = await service.supersedeDecision({ ...WORKSPACE, decisionId: "D-01", supersededByDecisionId: "D-02" });
  assert.equal(superseded.status, "superseded");
  assert.equal(superseded.supersededByDecisionId, "D-02");
});

test("Decision Ledger stores under <sha256>/ledger.json, migrates legacy flat files, fails closed on corruption, and ratifies idempotently under concurrency and interrupted stamps", async (t: TestContext) => {
  const { createHash } = await import("node:crypto");
  const { readFile, writeFile } = await import("node:fs/promises");
  const { createDecisionLedgerStore } = await import("../packages/services/src/model-comparisons/decisionLedgerStore.js");

  const dir = await mkdtemp(join(tmpdir(), "cross-lab-durability-"));
  const ledgerDir = await mkdtemp(join(tmpdir(), "cross-lab-durability-ledger-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ledgerDir, { recursive: true, force: true });
  });

  const service = createModelComparisonService({
    dir,
    decisionLedgerDir: ledgerDir,
    generateText: async ({ messages, selection }) => {
      const joined = messages.map((m) => m.content).join("\n");
      if (joined.includes("Distill consensus points")) {
        return {
          text: JSON.stringify({
            consensusPoints: ["Harden persistence."],
            faultLines: [],
            motions: [{ id: "M1", title: "Fail closed", proposal: "Never wipe corrupt ledgers.", acceptanceGates: ["Pass"], killSwitches: ["Stop"], votingRule: "majority" }],
          }),
        };
      }
      if (joined.includes("STRICT RULE: The motion tallies below are final")) {
        return { text: "Ratified durability hardening." };
      }
      if (joined.includes("Wave 2 — Cross-Examination")) {
        const peer = selection.modelId === "m1" ? "seat-2" : "seat-1";
        return {
          text: JSON.stringify({
            peerCrossExam: [{ targetSeatId: peer, disposition: "agree", claimRef: "Durability", response: "Agreed." }],
            votes: [{ motionId: "M1", vote: "YES", rationale: "Clean." }],
          }),
        };
      }
      return { text: `Wave 1 output from ${selection.modelId}` };
    },
  });
  t.after(() => service.disposeAll());

  const config: CouncilSessionConfig = {
    preset: "decision",
    protocol: "cross-lab-5x5",
    executionMode: "text-only",
    seats: [
      { seatId: "seat-1", title: "Architect", model: "local/m1", localExecution: true },
      { seatId: "seat-2", title: "Auditor", model: "local/m2", localExecution: true },
    ],
    rubric: COUNCIL_PRESETS.decision.rubric,
    chairModel: "local/m1",
    quorum: 2,
    autoAdvanceWave2: true,
  };
  const created = await service.createComparison({ mode: "side-by-side", models: ["local/m1", "local/m2"], title: "Durability test", config });
  await service.sendPrompt({ ...WORKSPACE, comparisonId: created.id, prompt: "Verify durability and idempotent ratification." });
  await service.whenIdle(created.id);

  const settled = await service.getComparison({ comparisonId: created.id });
  const turnId = settled!.turns[0]!.id;

  // Concurrent ratification calls for the same turn must allocate only ONE D-01.
  const [r1, r2, r3] = await Promise.all([
    service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId }),
    service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId }),
    service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId }),
  ]);
  assert.equal(r1.decisionId, "D-01");
  assert.equal(r2.decisionId, "D-01");
  assert.equal(r3.decisionId, "D-01");
  assert.equal((await service.listDecisions(WORKSPACE)).length, 1);

  // Verify canonical `<sha256(workspaceKey)>/ledger.json` storage layout (key = workspaceIdentity || workspacePath).
  const workspaceKey = WORKSPACE.workspaceIdentity || WORKSPACE.workspacePath;
  const fullHash = createHash("sha256").update(workspaceKey, "utf8").digest("hex");
  const canonicalLedgerPath = join(ledgerDir, fullHash, "ledger.json");
  const rawLedger = await readFile(canonicalLedgerPath, "utf8");
  assert.equal(JSON.parse(rawLedger).nextSequence, 2);

  // Simulate an interrupted comparison stamp (decisionId stripped from comparison file while D-01 exists in ledger).
  const comparisonFile = join(dir, `${created.id}.json`);
  const compJson = JSON.parse(await readFile(comparisonFile, "utf8")) as {
    turns: Array<{ crossLab5x5?: { ratification?: { decisionId?: string } } }>;
  };
  delete compJson.turns[0]!.crossLab5x5!.ratification!.decisionId;
  await writeFile(comparisonFile, JSON.stringify(compJson, null, 2), "utf8");

  const recovered = await service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId });
  assert.equal(recovered.decisionId, "D-01", "Crash recovery retry must reuse existing D-01 instead of allocating D-02");
  assert.equal((await service.listDecisions(WORKSPACE)).length, 1);
  const restamped = await service.getComparison({ comparisonId: created.id });
  assert.equal(restamped?.turns[0]?.crossLab5x5?.ratification?.decisionId, "D-01");

  // Corrupting ledger.json must fail closed on list/record/supersede and NEVER overwrite existing file contents.
  const corruptBytes = "{ not valid json — preserve me";
  await writeFile(canonicalLedgerPath, corruptBytes, "utf8");
  await assert.rejects(() => service.listDecisions(WORKSPACE), /corrupted|refusing to overwrite/u);
  await assert.rejects(
    () => service.ratifyCrossLabDecision({ ...WORKSPACE, comparisonId: created.id, turnId }),
    /corrupted|refusing to overwrite/u,
  );
  assert.equal(await readFile(canonicalLedgerPath, "utf8"), corruptBytes, "Corrupted ledger file must not be overwritten");

  // Legacy flat `<sha256.slice(0,32)>.json` files remain readable and migrate to canonical `<sha256>/ledger.json`.
  const legacyDir = await mkdtemp(join(tmpdir(), "cross-lab-legacy-ledger-"));
  t.after(() => rm(legacyDir, { recursive: true, force: true }));
  const legacyKey = "/local/legacy-workspace";
  const legacyHash = createHash("sha256").update(legacyKey, "utf8").digest("hex");
  const legacyPath = join(legacyDir, `${legacyHash.slice(0, 32)}.json`);
  await writeFile(
    legacyPath,
    JSON.stringify({
      version: 1,
      workspaceKey: legacyKey,
      nextSequence: 2,
      entries: [
        { ...r1, workspacePath: legacyKey, decisionId: "D-01", councilSessionId: "legacy-session", turnId: "legacy-turn" },
      ],
    }),
    "utf8",
  );
  const legacyStore = createDecisionLedgerStore({ dir: legacyDir });
  const loadedLegacy = await legacyStore.list({ workspacePath: legacyKey });
  assert.equal(loadedLegacy.length, 1);
  assert.equal(loadedLegacy[0]?.decisionId, "D-01");
  const migratedD2 = await legacyStore.record(
    { workspacePath: legacyKey },
    {
      workspacePath: legacyKey,
      councilSessionId: "new-session",
      turnId: "new-turn",
      title: "Post-migration decision",
      status: "ratified",
      chairModel: r1.chairModel,
      roster: r1.roster,
      motions: r1.motions,
      actionPlan: "Migrated cleanly.",
    },
  );
  assert.equal(migratedD2.decisionId, "D-02");
  const canonicalMigrated = JSON.parse(await readFile(join(legacyDir, legacyHash, "ledger.json"), "utf8")) as {
    nextSequence: number;
    entries: Array<{ decisionId: string }>;
  };
  assert.equal(canonicalMigrated.nextSequence, 3);
  assert.deepEqual(canonicalMigrated.entries.map((e) => e.decisionId), ["D-01", "D-02"]);
});
