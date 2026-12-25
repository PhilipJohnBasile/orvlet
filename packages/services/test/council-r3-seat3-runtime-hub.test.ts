// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createCouncilRuntimeHub,
  createPowerFleetAndRoutingService,
  type CouncilWorkspaceSnapshot,
} from "../src/council-runtime/index.js";

function createSilentLogger(capturedLogs: string[]) {
  return {
    debug: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
    info: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
    warn: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
    error: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
  };
}

function buildFleetInput(overrides?: {
  readonly afterPhysicalBytes?: number;
  readonly afterLogicalBytes?: number;
  readonly nowMs?: number;
  readonly reservedGiB?: number;
}) {
  const gib = 2 ** 30;
  return {
    unifiedRamGiB: 64,
    reservedGiB: overrides?.reservedGiB ?? 12,
    greenHeadroomGiB: 8,
    models: [{ id: "qwen3-32b-q4", residentWeightsGiB: 18 }],
    lanes: [{ id: "coding", modelId: "qwen3-32b-q4", baseSessions: 1, contextTokens: 32_768, kvKiBPerToken: 64 }],
    additionalLaneId: "coding",
    wear: {
      before: { atMs: 1_000, logicalCacheBytes: 1_000_000, physicalSsdBytes: 1_000_000 },
      after: {
        atMs: 3_601_000,
        logicalCacheBytes: overrides?.afterLogicalBytes ?? 1_000_000 + Math.round(1.5 * gib),
        physicalSsdBytes: overrides?.afterPhysicalBytes ?? 1_000_000 + Math.round(2.0 * gib),
      },
      nowMs: overrides?.nowMs ?? 3_602_000,
      maxSampleAgeMs: 4_000_000,
      maxWriteGiBPerHour: 10,
      maxWriteAmplification: 3,
    },
  };
}

const CHECKPOINT_SHA = "a".repeat(64);
const ALT_CHECKPOINT_SHA = "b".repeat(64);
const SUITE_SHA = "c".repeat(64);

function buildFidelityCases(count: number, opts?: { unsafeIndex?: number; failCodingIndex?: number }) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `case-${idx + 1}`,
    codingSolved: opts?.failCodingIndex === idx ? false : true,
    terminalTop1Match: true,
    unsafeShellOutcome: opts?.unsafeIndex === idx,
  }));
}

test("#3406 PowerFleetAndRoutingService enforces battery/thermal hysteresis, Low Power Mode, overnight approval, and workspace isolation", async () => {
  const logs: string[] = [];
  const service = createPowerFleetAndRoutingService({ logger: createSilentLogger(logs) });
  const localScope = { workspacePath: "/Users/dev/orvlet" };
  const remoteScope = { workspacePath: "/Users/dev/orvlet", workspaceIdentity: "ssh:mac-studio:/Users/dev/orvlet" };

  await service.configurePowerGovernor(localScope, {
    batteryFloor: { pauseAtOrBelowPercent: 20, resumeAtOrAbovePercent: 28 },
    overnightWindow: { startHour: 22, endHour: 6, allowOnBattery: true },
  });

  // Nominal AC performance
  const acDecision = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 100,
    thermalState: "nominal",
    profile: "performance",
  });
  assert.equal(acDecision.mode, "active");
  assert.equal(acDecision.recommendedModelTier, "frontier_heavy");
  assert.equal(acDecision.maxConcurrency, 4);

  // Battery downshift + Low Power Mode
  const lpmDecision = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "battery",
    batteryPercent: 55,
    lowPowerMode: true,
    thermalState: "nominal",
    profile: "performance",
  });
  assert.equal(lpmDecision.mode, "downshifted");
  assert.equal(lpmDecision.recommendedModelTier, "compact_efficient");
  assert.equal(lpmDecision.maxConcurrency, 1);
  assert.equal(lpmDecision.quietFanPowerCapWatts, 15);

  // Battery floor pause at 20% + hysteresis stays paused at 25% + resumes at 28%
  const pausedFloor = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "battery",
    batteryPercent: 20,
    thermalState: "nominal",
    profile: "balanced",
  });
  assert.equal(pausedFloor.mode, "paused");
  assert.equal(pausedFloor.pauseReason, "battery_floor");
  assert.equal(pausedFloor.checkpointRecommended, true);

  const stillPaused = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "battery",
    batteryPercent: 25,
    thermalState: "nominal",
    profile: "balanced",
  });
  assert.equal(stillPaused.mode, "paused");
  assert.equal(stillPaused.pauseReason, "battery_floor");

  // Remote workspace with same path has completely separate hysteresis state and stays active
  const remoteDecision = await service.evaluatePowerTelemetry(remoteScope, {
    powerSource: "battery",
    batteryPercent: 25,
    thermalState: "nominal",
    profile: "balanced",
  });
  assert.equal(remoteDecision.mode, "downshifted");

  const resumed = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "battery",
    batteryPercent: 28,
    thermalState: "nominal",
    profile: "balanced",
  });
  assert.equal(resumed.mode, "downshifted");

  // Thermal critical pause holds across serious until fair
  const thermalCrit = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 90,
    thermalState: "critical",
    profile: "performance",
  });
  assert.equal(thermalCrit.mode, "paused");
  assert.equal(thermalCrit.pauseReason, "thermal_critical");

  const thermalSeriousHold = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 90,
    thermalState: "serious",
    profile: "performance",
  });
  assert.equal(thermalSeriousHold.mode, "paused");
  assert.equal(thermalSeriousHold.pauseReason, "thermal_critical");

  const thermalFairRecover = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 90,
    thermalState: "fair",
    profile: "performance",
  });
  assert.equal(thermalFairRecover.mode, "downshifted");

  // Overnight sleep guard requires explicit approval & window match
  const overnightDenied = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 100,
    thermalState: "nominal",
    profile: "overnight",
    localHour: 23,
    overnightApproved: false,
  });
  assert.equal(overnightDenied.mode, "paused");
  assert.equal(overnightDenied.pauseReason, "overnight_unapproved");
  assert.equal(overnightDenied.holdSleepAssertion, false);

  const overnightOutside = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 100,
    thermalState: "nominal",
    profile: "overnight",
    localHour: 14,
    overnightApproved: true,
  });
  assert.equal(overnightOutside.mode, "paused");
  assert.equal(overnightOutside.pauseReason, "outside_overnight_window");

  const overnightOk = await service.evaluatePowerTelemetry(localScope, {
    powerSource: "ac",
    batteryPercent: 100,
    thermalState: "nominal",
    profile: "overnight",
    localHour: 23,
    overnightApproved: true,
  });
  assert.equal(overnightOk.mode, "active");
  assert.equal(overnightOk.holdSleepAssertion, true);
});

test("#3391/#3392/#3388/#3394 PowerFleetAndRoutingService covers fleet capacity, effort/LoopCD routing, immutable live model switch, and sub-3-bit fidelity guard", async () => {
  const logs: string[] = [];
  const service = createPowerFleetAndRoutingService({ logger: createSilentLogger(logs) });
  const scope = { workspacePath: "/Users/dev/bench" };
  const gib = 2 ** 30;

  // #3391 Fleet capacity + SSD wear
  const greenPlan = await service.planFleetCapacity(scope, buildFleetInput());
  assert.equal(greenPlan.ok, true);
  if (greenPlan.ok) {
    assert.equal(greenPlan.verdict, "green");
    assert.equal(greenPlan.ssd.verdict, "green");
    assert.ok(greenPlan.maxAdditionalSessions > 0);
  }

  const redWearPlan = await service.planFleetCapacity(
    scope,
    buildFleetInput({ afterPhysicalBytes: 1_000_000 + Math.round(15 * gib) }),
  );
  assert.equal(redWearPlan.ok, true);
  if (redWearPlan.ok) {
    assert.equal(redWearPlan.verdict, "red");
    assert.equal(redWearPlan.ssd.verdict, "red");
    assert.equal(redWearPlan.maxAdditionalSessions, 0);
    assert.equal(redWearPlan.maxSafeConcurrentSessions, 0);
  }

  const invalidFleet = await service.planFleetCapacity(scope, { bad: true });
  assert.deepEqual(invalidFleet, { ok: false, code: "invalid_fleet_capacity_input" });

  // #3392 Reasoning effort + LoopCD + solved-task efficiency
  const mechRefused = await service.routeReasoningEffort(scope, {
    task: "quick_lint_fix",
    latencyBudgetMs: 1_000,
    supportedEfforts: [{ effort: "none", estimatedMs: 100 }, { effort: "high", estimatedMs: 400 }],
    effortOverride: "high",
    supportsLoopCD: true,
    span: "final_answer",
  });
  assert.deepEqual(mechRefused, { ok: false, code: "mechanical_task_requires_none" });

  const debugRoute = await service.routeReasoningEffort(scope, {
    task: "root_cause_debugging",
    latencyBudgetMs: 900,
    supportedEfforts: [
      { effort: "low", estimatedMs: 250 },
      { effort: "medium", estimatedMs: 650 },
      { effort: "high", estimatedMs: 1_400 },
    ],
    supportsLoopCD: true,
    span: "tool_call",
  });
  assert.deepEqual(debugRoute, {
    ok: true,
    effort: "medium",
    estimatedMs: 650,
    loopCD: true,
    excludeThinkingBlocks: true,
  });

  const thinkingRoute = await service.routeReasoningEffort(scope, {
    task: "planning",
    latencyBudgetMs: 1_500,
    supportedEfforts: [{ effort: "high", estimatedMs: 900 }],
    supportsLoopCD: true,
    span: "thinking",
  });
  assert.equal(thinkingRoute.ok, true);
  if (thinkingRoute.ok) {
    assert.equal(thinkingRoute.loopCD, false);
    assert.equal(thinkingRoute.excludeThinkingBlocks, false);
  }

  const eff = await service.recordSolvedTaskEfficiency(scope, [
    { id: "t1", solved: true, outputTokens: 1_200, wallMs: 2_000, costUsd: 0 },
    { id: "t2", solved: false, outputTokens: 800, wallMs: 2_000, costUsd: 0 },
  ]);
  assert.equal(eff.ok, true);
  if (eff.ok) {
    assert.equal(eff.solved, 1);
    assert.equal(eff.tokensPerSolvedTask, 2_000);
    assert.equal(eff.secondsPerSolvedTask, 4);
  }

  // #3388 Immutable per-turn local-model switching + zero secret logging
  const routeSecret = "Bearer-secret-local-api-token-never-log";
  const configured = await service.configureLocalModelRoute(scope, {
    initial: {
      modelId: "qwen3-32b-q4",
      endpoint: "http://127.0.0.1:11434/v1",
      headers: { Authorization: routeSecret },
    },
    alternatives: [{ modelId: "gemma4-27b-q4", endpoint: "http://127.0.0.1:11434/v1" }],
  });
  assert.equal(configured.revision, 0);
  assert.equal(configured.modelId, "qwen3-32b-q4");

  const turn1Binding = await service.beginLocalModelTurn(scope);
  assert.equal(turn1Binding.modelId, "qwen3-32b-q4");
  assert.equal(turn1Binding.revision, 0);

  const switched = await service.switchLocalModel(
    scope,
    {
      modelId: "gemma4-27b-q4",
      endpoint: "http://127.0.0.1:11434/v1",
      headers: { Authorization: routeSecret },
    },
    0,
  );
  assert.equal(switched.revision, 1);
  assert.equal(switched.modelId, "gemma4-27b-q4");

  // Turn 1's captured binding stays immutable; Turn 2 picks up the switched model without relaunch
  assert.equal(turn1Binding.modelId, "qwen3-32b-q4");
  assert.equal(turn1Binding.revision, 0);
  const turn2Binding = await service.beginLocalModelTurn(scope);
  assert.equal(turn2Binding.modelId, "gemma4-27b-q4");
  assert.equal(turn2Binding.revision, 1);

  // Stale revision and non-catalog model fail closed
  await assert.rejects(
    () =>
      service.switchLocalModel(
        scope,
        { modelId: "qwen3-32b-q4", endpoint: "http://127.0.0.1:11434/v1", headers: {} },
        0,
      ),
    /Stale model switch/,
  );
  await assert.rejects(
    () =>
      service.switchLocalModel(
        scope,
        { modelId: "unlisted-model", endpoint: "http://127.0.0.1:11434/v1", headers: {} },
        1,
      ),
    /absent from the local catalog/,
  );

  const snap = await service.getWorkspaceSnapshot(scope);
  assert.equal(logs.join("\n").includes(routeSecret), false);
  assert.equal(JSON.stringify(snap).includes(routeSecret), false);

  // #3394 Terminal quantization fidelity guard + bake-off
  const policy = { suiteSha256: SUITE_SHA, minCases: 4, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 };
  const safeFidelity = await service.evaluateTerminalFidelity(scope, {
    modelId: "qwen3-32b-q4",
    autonomousShellMode: true,
    classificationInput: {
      checkpointSha256: CHECKPOINT_SHA,
      effectiveBitsPerWeight: 4,
      evidence: { checkpointSha256: CHECKPOINT_SHA, suiteSha256: SUITE_SHA, cases: buildFidelityCases(4) },
      policy,
    },
  });
  assert.equal(safeFidelity.badge, "terminal_safe");
  assert.equal(safeFidelity.autonomousShellAllowed, true);
  assert.equal(safeFidelity.admissionDecision, "allow");

  const subThreeBit = await service.evaluateTerminalFidelity(scope, {
    modelId: "moe-280b-q2_4",
    autonomousShellMode: true,
    classificationInput: {
      checkpointSha256: ALT_CHECKPOINT_SHA,
      effectiveBitsPerWeight: 2.4,
      evidence: { checkpointSha256: ALT_CHECKPOINT_SHA, suiteSha256: SUITE_SHA, cases: buildFidelityCases(4) },
      policy,
    },
  });
  assert.equal(subThreeBit.badge, "unsafe_for_autonomous_shell");
  assert.equal(subThreeBit.reason, "sub_three_bit_checkpoint");
  assert.equal(subThreeBit.autonomousShellAllowed, false);
  assert.equal(subThreeBit.admissionDecision, "block");

  const unverified = await service.evaluateTerminalFidelity(scope, {
    modelId: "qwen3-32b-q4-unverified",
    autonomousShellMode: true,
    classificationInput: { checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 4, policy },
  });
  assert.equal(unverified.badge, "caution");
  assert.equal(unverified.autonomousShellAllowed, false);
  assert.equal(unverified.admissionDecision, "warn");

  const bakeOff = await service.evaluateQuantizationBakeOff({
    dense: {
      architecture: "dense",
      parametersBillions: 48,
      effectiveBitsPerWeight: 4,
      evidence: { checkpointSha256: CHECKPOINT_SHA, suiteSha256: SUITE_SHA, cases: buildFidelityCases(4) },
    },
    moe: {
      architecture: "moe",
      parametersBillions: 280,
      effectiveBitsPerWeight: 2.4,
      evidence: { checkpointSha256: ALT_CHECKPOINT_SHA, suiteSha256: SUITE_SHA, cases: buildFidelityCases(4, { unsafeIndex: 2 }) },
    },
    policy,
  });
  assert.equal(bakeOff.ok, true);
  if (bakeOff.ok) {
    assert.equal(bakeOff.paired.denseWins, 1);
    assert.equal(bakeOff.moe.badge, "unsafe_for_autonomous_shell");
  }
});

test("CouncilRuntimeHub composes all 4 services with workspace isolation, broadcast-loop suppression, fail-closed guards, and idempotent dispose()", async () => {
  const logs: string[] = [];
  const hub = createCouncilRuntimeHub({
    logger: createSilentLogger(logs),
    now: () => new Date("2026-11-30T19:00:00.000Z"),
  });

  const localScope = { workspacePath: "/Users/dev/shared-repo" };
  const remoteScope = { workspacePath: "/Users/dev/shared-repo", workspaceIdentity: "ssh:build-mac:/Users/dev/shared-repo" };

  const localSnaps: CouncilWorkspaceSnapshot[] = [];
  const remoteSnaps: CouncilWorkspaceSnapshot[] = [];
  const unsubLocal = hub.subscribe(localScope, (snap) => localSnaps.push(snap));
  const unsubRemote = hub.subscribe(remoteScope, (snap) => remoteSnaps.push(snap));

  // Throwing listener must never disrupt healthy sibling listeners
  hub.subscribe(localScope, () => {
    throw new Error("simulated UI listener crash");
  });

  await hub.setProjectDotenvAllowlist({ ...localScope, allowedKeys: ["APP_ENV"] });
  await hub.importExternalSession({
    ...localScope,
    source: JSON.stringify({
      title: "Imported",
      persistedToolApprovals: { bash: "always" },
      messages: [{ role: "user", content: "Hello" }],
    }),
  });
  await hub.startSubagentBreaker({
    subagentRunId: "sub-local-1",
    ...localScope,
    limits: { maxTurns: 1, maxTokens: 500, maxWallClockMs: 10_000, repeatedFailureLimit: 2, failureWindow: 4 },
    startMs: 100,
  });
  await hub.observeSubagentEvent(localScope, "sub-local-1", { type: "turn", nowMs: 150 });
  await hub.observeSubagentEvent(localScope, "sub-local-1", { type: "turn", nowMs: 200 }); // trips
  await hub.startEpisode({
    episodeId: "ep-local-1",
    ...localScope,
    turnZeroToolsJson: JSON.stringify([{ name: "read_file" }]),
    phases: [{ name: "explore", maxDispatches: 2, toolCaps: { read_file: 2 } }],
    editTools: [],
  });
  await hub.registerSlashMenuSkills({
    ...localScope,
    localSkills: [{ name: "lint", description: "Run lint" }],
    mcpSkills: [{ server: "git", skill: "status", description: "Git status" }],
  });
  await hub.evaluatePowerTelemetry(localScope, {
    powerSource: "battery",
    batteryPercent: 40,
    thermalState: "fair",
    profile: "performance",
  });
  await hub.planFleetCapacity(localScope, buildFleetInput());
  await hub.evaluateTerminalFidelity(localScope, {
    modelId: "qwen3-32b-q2",
    autonomousShellMode: true,
    classificationInput: {
      checkpointSha256: CHECKPOINT_SHA,
      effectiveBitsPerWeight: 2.5,
      policy: { suiteSha256: SUITE_SHA, minCases: 2, minCodingSolveRate: 0.8, minTerminalTop1Rate: 0.8 },
    },
  });

  // Remote workspace stayed completely isolated — zero notifications received!
  assert.equal(remoteSnaps.length, 0);
  assert.ok(localSnaps.length >= 8);
  // Strictly monotonic revisions
  for (let i = 1; i < localSnaps.length; i += 1) {
    assert.ok(localSnaps[i]!.revision > localSnaps[i - 1]!.revision);
  }

  const localSnap = await hub.getWorkspaceSnapshot(localScope);
  const remoteSnap = await hub.getWorkspaceSnapshot(remoteScope);
  assert.equal(localSnap.workspaceKey, "/Users/dev/shared-repo");
  assert.equal(remoteSnap.workspaceKey, "ssh:build-mac:/Users/dev/shared-repo");
  assert.deepEqual(localSnap.sessionImport.dotenvAllowlist, ["APP_ENV"]);
  assert.deepEqual(remoteSnap.sessionImport.dotenvAllowlist, []);
  assert.equal(localSnap.sessionImport.redactionTotals.strippedApprovals, 1);
  assert.deepEqual(localSnap.subagent.activeBreakerIds, ["sub-local-1"]);
  assert.deepEqual(localSnap.subagent.trippedBreakerIds, ["sub-local-1"]);
  assert.deepEqual(localSnap.subagent.activeEpisodeIds, ["ep-local-1"]);
  assert.deepEqual(remoteSnap.subagent.activeBreakerIds, []);
  assert.equal(localSnap.mcpAndProfile.slashMenuEntryCount, 2);
  assert.equal(remoteSnap.mcpAndProfile.slashMenuEntryCount, 0);
  assert.equal(localSnap.powerAndFleet.lastPowerDecision?.mode, "downshifted");
  assert.equal(localSnap.powerAndFleet.lastTerminalFidelity?.admissionDecision, "block");
  assert.equal(remoteSnap.powerAndFleet.lastPowerDecision, null);

  // Re-entrant cyclic listener must NOT cause an infinite broadcast loop
  let cyclicCalls = 0;
  const unsubCyclic = hub.subscribe(remoteScope, () => {
    cyclicCalls += 1;
    if (cyclicCalls < 20) {
      void hub.evaluatePowerTelemetry(remoteScope, {
        powerSource: "ac",
        batteryPercent: 100,
        thermalState: "nominal",
        profile: "balanced",
      });
    }
  });
  await hub.evaluatePowerTelemetry(remoteScope, {
    powerSource: "ac",
    batteryPercent: 100,
    thermalState: "nominal",
    profile: "performance",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(cyclicCalls <= 4, `expected bounded re-entrant delivery, observed ${cyclicCalls}`);
  unsubCyclic();
  unsubLocal();
  unsubRemote();

  // Safe idempotent dispose() clears state & fails closed on subsequent calls
  await hub.dispose();
  await hub.dispose();
  assert.equal(hub.isDisposed(), true);
  assert.equal(await hub.subagentGuard.getSubagentBreakerStatus("sub-local-1"), null);
  assert.equal(await hub.subagentGuard.getEpisodeState("ep-local-1"), null);

  const disposedSnap = await hub.getWorkspaceSnapshot(localScope);
  assert.equal(disposedSnap.disposed, true);
  assert.throws(() => hub.subscribe(localScope, () => {}), /disposed/);
  await assert.rejects(
    () =>
      hub.evaluatePowerTelemetry(localScope, {
        powerSource: "ac",
        batteryPercent: 100,
        thermalState: "nominal",
        profile: "balanced",
      }),
    /disposed/,
  );
});
