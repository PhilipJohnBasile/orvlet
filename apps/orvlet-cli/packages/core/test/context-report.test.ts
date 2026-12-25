// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/context-report.test.ts
// /context facts in the runtime (specs/context-and-doctor.md): instructions and memory are measured
// apart, and the projection keeps the last main-session request's breakdown and window.
import assert from "node:assert/strict";
import test from "node:test";
import { apply, SessionEventType, type SessionEvent, type SessionProjection } from "@orvlet/contracts";
import { buildRequestUserContextSection } from "../src/context/sections/request-user-context.ts";
import * as contextUsage from "../src/runtime/methods/context-usage.ts";

test("the combined instructions block reports its instructions and memory parts", () => {
  const section = buildRequestUserContextSection({
    userInstructions: {
      content: "Use tabs.",
      fileName: "AGENTS.md",
      filePath: "/repo/AGENTS.md",
      bytesRead: 9,
      sizeBytes: 9,
    } as never,
    memoryIndexContent: "- [Prefers tabs](tabs.md)",
    memoryRoot: "/Users/me/.orvlet/memory",
  });
  assert.ok(section);
  const parts = Object.fromEntries((section.parts ?? []).map((part) => [part.kind, part.chars]));
  assert.ok((parts.memory ?? 0) > 0);
  assert.ok((parts.instructions ?? 0) > 0);
  assert.equal((parts.memory ?? 0) + (parts.instructions ?? 0), section.chars);
  assert.ok(section.content.includes("Use tabs."));

  const instructionsOnly = buildRequestUserContextSection({
    userInstructions: { content: "Be brief.", fileName: "AGENTS.md", filePath: "/repo/AGENTS.md" } as never,
  });
  assert.deepEqual(instructionsOnly?.parts, [{ kind: "instructions", chars: instructionsOnly?.chars }]);
});

function modelComplete(payload: Record<string, unknown>): SessionEvent {
  return {
    id: "event-1",
    sessionId: "session-1",
    type: SessionEventType.ModelComplete,
    timestamp: new Date(),
    traceId: "trace-1",
    sequenceNumber: 1,
    payload,
  } as never;
}

test("the projection keeps the last main request's breakdown and serving window only", () => {
  const base = { contextUsed: 0, contextWindow: 200_000 } as SessionProjection;
  const breakdown = [
    { source: "system_prompt", chars: 1_000 },
    { source: "instructions", chars: 200 },
    { source: "memory", chars: 50 },
  ];
  const main = apply(
    base,
    modelComplete({
      querySource: "main_turn",
      usage: { inputTokens: 1_234 },
      contextWindow: 32_768,
      contextUsageBreakdown: breakdown,
    }),
  );
  assert.equal(main.lastRequestContextWindow, 32_768);
  assert.deepEqual(main.contextUsageBreakdown, breakdown);
  const sidecar = apply(
    main,
    modelComplete({ querySource: "title", usage: { inputTokens: 9 }, contextWindow: 8_192, contextUsageBreakdown: [] }),
  );
  assert.equal(sidecar.lastRequestContextWindow, 32_768);
  assert.deepEqual(sidecar.contextUsageBreakdown, breakdown);
});

function section(source: string, injectionTarget: "system" | "meta_user", chars: number, parts?: unknown) {
  return {
    name: source,
    source,
    injectionTarget,
    cacheHint: "stable",
    chars,
    tokens: Math.ceil(chars / 4),
    content: "x".repeat(chars),
    preview: "",
    ...(parts ? { parts } : {}),
  };
}

test("the runtime breakdown reports instructions and memory apart from the system prompt", () => {
  const runtime = {
    latestContextBuildResult: {
      sections: [
        section("identity", "system", 4_000),
        section("memory", "system", 300),
        section("current_date", "meta_user", 40),
        section("workspace_instructions", "meta_user", 500),
        section("request_user_context", "meta_user", 1_200, [
          { kind: "instructions", chars: 1_000 },
          { kind: "memory", chars: 200 },
        ]),
      ],
    },
    skillLoadOutcome: undefined,
    estimatedMetric: contextUsage.estimatedMetric,
    estimatedMetricFromKnown: contextUsage.estimatedMetricFromKnown,
    sumMetrics: contextUsage.sumMetrics,
    buildContextUsageCategory: contextUsage.buildContextUsageCategory,
    buildToolUsageDetail: contextUsage.buildToolUsageDetail,
    buildSkillUsageDetails: contextUsage.buildSkillUsageDetails,
    buildMessageRoleBreakdown: contextUsage.buildMessageRoleBreakdown,
  };
  const snapshot = contextUsage.buildContextUsageSnapshot.call(runtime as never, {
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    model: { providerId: "llama", modelId: "qwen3" },
  } as never);
  const chars = Object.fromEntries(
    contextUsage.buildContextUsageBreakdownFromSnapshot(snapshot).map((item) => [item.source, item.chars]),
  );
  assert.equal(chars.system_prompt, 4_000);
  assert.equal(chars.meta_user_context, 40);
  assert.equal(chars.instructions, 1_500);
  assert.equal(chars.memory, 500);
  assert.ok((chars.messages ?? 0) > 0);
});
