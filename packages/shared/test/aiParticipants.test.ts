import assert from "node:assert/strict";
import test from "node:test";
import {
  acpAgentCapabilities,
  aguiAgentCapabilities,
  aiAttributionLabel,
  aiCapabilitiesSchema,
  aiModelLabel,
  aiRunDisplayStatus,
  externalAgentCapabilities,
  foldAiSessionRefs,
  hasActiveReasoningLevels,
  orvletModelCapabilities,
  parseAiRuns,
  resolveSessionAi,
  type AiRunRecord,
} from "../src/ai-participants.ts";
import { aiCapabilitySummary, aiLimits, externalAgentRoomEligibility } from "../src/ai-capability-limits.ts";

const run = (overrides: Partial<AiRunRecord> = {}): AiRunRecord => ({
  version: 1,
  runId: "t1",
  turnNumber: 0,
  ai: { runner: "orvlet", id: "orvlet", integration: "orvlet", title: "Orvlet", location: "local" },
  workspaceKey: "workspace",
  cwd: "/project",
  status: "running",
  startedAt: 1,
  ...overrides,
});

test("every builder produces a valid description", () => {
  for (const capabilities of [
    orvletModelCapabilities(undefined),
    orvletModelCapabilities({ toolCalling: "off", contextWindow: 4096 }),
    acpAgentCapabilities(),
    acpAgentCapabilities({ loadSession: true, image: true, contextTokens: 200_000 }),
    aguiAgentCapabilities(),
  ]) {
    assert.equal(aiCapabilitiesSchema.safeParse(capabilities).success, true);
  }
});

test("a model's facts decide its capabilities, not its provider", () => {
  const textOnly = orvletModelCapabilities({ toolCalling: "off", contextWindow: 4096 });
  assert.equal(textOnly.tools.orvletTools, false);
  assert.equal(textOnly.approvals.kind, "none");
  assert.equal(textOnly.contextWindow.tokens, 4096);
  assert.equal(textOnly.source, "reported");
  const full = orvletModelCapabilities({ toolCalling: "native", supportsImages: true });
  assert.equal(full.tools.orvletMcp, true);
  assert.equal(full.turn.images, true);
  assert.equal(full.contextWindow.source, "unknown");
});

test("an ACP agent is assumed until initialize answers", () => {
  assert.equal(acpAgentCapabilities().source, "assumed");
  assert.equal(acpAgentCapabilities().session.resume, false);
  const reported = acpAgentCapabilities({ loadSession: true, image: false, compaction: true });
  assert.equal(reported.source, "reported");
  assert.equal(reported.session.resume, true);
  assert.equal(reported.contextTransfer.compaction, "agent");
});

test("a driver reports only what it declares", () => {
  const bare = externalAgentCapabilities("reported", {});
  assert.equal(bare.session.fork, false);
  assert.equal(bare.turn.interrupt, false);
  assert.deepEqual(bare.session.permissionModes, []);
  assert.equal(bare.approvals.kind, "none");
  const flavor = acpAgentCapabilities({ loadSession: true, image: true }, { fork: true, permissionModes: ["supervised", "auto"], advertisedOptions: true });
  assert.equal(flavor.session.fork, true);
  assert.equal(flavor.session.modeSwitch, true);
  assert.equal(flavor.session.options, "advertised");
  assert.equal(aiCapabilitiesSchema.safeParse(flavor).success, true);
});

test("every missing capability has a stated policy", () => {
  const limits = aiLimits(acpAgentCapabilities());
  const names = limits.map((limit) => limit.capability);
  for (const name of ["session.resume", "session.modelSwitch", "turn.steer", "tools.orvletMcp", "contextWindow.tokens"]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(limits.every((limit) => limit.text.length > 0));
  assert.ok(aiLimits(orvletModelCapabilities({ toolCalling: "off" })).some((limit) => limit.capability === "tools.calling"));
  assert.ok(
    aiLimits(orvletModelCapabilities({ toolCalling: "text", supportsReasoning: false })).some(
      (limit) => limit.capability === "streaming.reasoning",
    ),
  );
  assert.ok(
    !aiLimits(orvletModelCapabilities({ toolCalling: "native", supportsReasoning: true })).some(
      (limit) => limit.capability === "streaming.reasoning",
    ),
  );
});

test("aiCapabilitySummary formats local reasoning, on-device non-reasoning and external agents from one description (row 3224)", () => {
  assert.equal(hasActiveReasoningLevels(undefined), false);
  assert.equal(hasActiveReasoningLevels({ values: ["default"] }), false);
  assert.equal(hasActiveReasoningLevels({ values: ["disabled"] }), false);
  assert.equal(hasActiveReasoningLevels({ values: ["disabled", "low", "medium", "high"] }), true);

  const engineGguf = orvletModelCapabilities({
    toolCalling: "native",
    supportsImages: false,
    supportsReasoning: true,
    contextWindow: 40_960,
  });
  assert.deepEqual(aiCapabilitySummary(engineGguf), [
    "Resumes its session",
    "Tools",
    "Reasoning",
    "Plans",
    "Model choice",
    "40K window",
  ]);

  const appleOnDevice = orvletModelCapabilities({
    toolCalling: "text",
    supportsImages: false,
    supportsReasoning: false,
    contextWindow: 8_192,
  });
  assert.deepEqual(aiCapabilitySummary(appleOnDevice), [
    "Resumes its session",
    "Tools",
    "Plans",
    "Model choice",
    "8K window",
  ]);

  assert.deepEqual(aiCapabilitySummary(acpAgentCapabilities()), ["Asks for approval", "Plans"]);
  assert.deepEqual(aiCapabilitySummary(aguiAgentCapabilities()), ["Resumes its session", "Plans"]);
});

test("an older snapshot resolves from its external agent", () => {
  const external = resolveSessionAi({ externalAgent: { id: "x", title: "X" } });
  assert.equal(external.ai.runner, "external");
  assert.equal(external.capabilities.source, "assumed");
  assert.equal(resolveSessionAi(undefined).ai.runner, "orvlet");
  const current = { ai: { runner: "external", id: "y", integration: "y", title: "Y", location: "agent" } as const, capabilities: aguiAgentCapabilities() };
  assert.equal(resolveSessionAi({ ai: current, externalAgent: { id: "x", title: "X" } }).ai.id, "y");
});

test("labels drop local file paths and repeated names", () => {
  assert.equal(aiModelLabel("/Volumes/Models/qwen"), undefined);
  assert.equal(aiModelLabel("~/models/qwen"), undefined);
  assert.equal(aiModelLabel("org/qwen-8b"), "org/qwen-8b");
  assert.equal(aiAttributionLabel({ runner: "orvlet", id: "orvlet", integration: "orvlet", title: "Orvlet", modelId: "qwen", location: "local" }), "Orvlet · qwen");
  assert.equal(aiAttributionLabel({ runner: "external", id: "a", integration: "a", title: "Agent", location: "agent" }), "Agent");
});

test("runs read oldest first and invalid records are skipped", () => {
  const runs = parseAiRuns([
    { data: run({ runId: "b", startedAt: 2 }), time: { updated: 2 } },
    { data: { version: 9 }, time: { updated: 3 } },
    { data: run({ runId: "a", startedAt: 1 }), time: { updated: 1 } },
  ]);
  assert.deepEqual(runs.map((item) => item.runId), ["a", "b"]);
});

test("a run left running is interrupted unless it is the active one", () => {
  assert.equal(aiRunDisplayStatus(run(), undefined), "interrupted");
  assert.equal(aiRunDisplayStatus(run(), "t1"), "running");
  assert.equal(aiRunDisplayStatus(run({ status: "completed" }), undefined), "completed");
});

test("a legacy binding counts only when no newer reference exists", () => {
  const legacy = {
    data: { agentId: "a", title: "A", acpSessionId: "old", active: false },
    time: { updated: 5 },
  };
  assert.equal(foldAiSessionRefs([], [legacy]).get("a")?.nativeId, "old");
  const current = {
    data: { version: 1, aiId: "a", integration: "a", title: "A", kind: "acp", nativeId: "new", updatedAt: 6 },
    time: { updated: 6 },
  };
  assert.equal(foldAiSessionRefs([current], [legacy]).get("a")?.nativeId, "new");
  assert.equal(foldAiSessionRefs([], [{ data: { agentId: "a", title: "A" }, time: { updated: 1 } }]).size, 0);
});

test("a room or council seat is capability-gated, never name-gated (row 3229)", () => {
  // An ACP agent (streamed text, prompt input, relayed approvals) may sit: the room denies tools.
  assert.equal(externalAgentRoomEligibility(acpAgentCapabilities({ loadSession: true, image: false })).eligible, false);
  const assumed = externalAgentCapabilities("assumed", {});
  assert.equal(externalAgentRoomEligibility({ ...assumed, tools: { ...assumed.tools, calling: "off" } }).eligible, false);
  // A text-only external AI may sit even without relayed approvals: it cannot call tools at all.
  const textOnly = externalAgentCapabilities("reported", {});
  assert.deepEqual(externalAgentRoomEligibility({ ...textOnly, tools: { ...textOnly.tools, calling: "off" } }), { eligible: true });
  // An agent whose tools Orvlet cannot deny may not sit in a no-tools room, and the reason says so.
  const ungoverned = externalAgentRoomEligibility(externalAgentCapabilities("reported", { approvals: "none" }));
  assert.equal(ungoverned.eligible, false);
  assert.match(ungoverned.eligible === false ? ungoverned.reason : "", /tools/u);
  // Without streamed text there is nothing to put in the room transcript.
  const silent = acpAgentCapabilities();
  const noText = externalAgentRoomEligibility({ ...silent, streaming: { ...silent.streaming, text: false } });
  assert.equal(noText.eligible, false);
  assert.match(noText.eligible === false ? noText.reason : "", /text/u);
  // The built-in agent is not an external seat; its models already sit as model participants.
  assert.equal(externalAgentRoomEligibility(orvletModelCapabilities({ toolCalling: "native" })).eligible, false);
});
