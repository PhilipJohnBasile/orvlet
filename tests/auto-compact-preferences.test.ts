import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  InMemorySessionEventStore,
  createRootTraceContext,
  type Model,
  type SessionId,
} from "../apps/orvlet-cli/packages/contracts/src/index.js";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  orvletSessionRuntimePreferencesResultSchema,
  orvletWorkspaceUpdateCompactionPreferencesParamsSchema,
} from "../packages/shared/src/index.js";
import { createSettingService } from "../packages/services/src/setting/settingService.js";
import { AgentRuntime } from "../apps/orvlet-cli/packages/core/src/runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../apps/orvlet-cli/packages/core/src/runtime/internal.js";
import type { AutoCompactLoopContext } from "../apps/orvlet-cli/packages/core/src/runtime/methods/turn-loop-state.js";
import { updateCompactionPreferences } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/compaction-preferences.js";
import type { OrvletProtocolAgentServerContext } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-types.js";

test("stored defaults are preserved and invalid writes or protocol values are rejected", () => {
  assert.equal(appSettingsSchema.parse({}).autoCompactThresholdPercent, 100);
  assert.equal(
    appSettingsSchema.parse({ autoCompactThresholdPercent: "bad", memoryEnabled: true })
      .memoryEnabled,
    true,
  );
  assert.equal(
    appSettingsSchema.parse({ autoCompactThresholdPercent: "bad" }).autoCompactThresholdPercent,
    100,
  );
  const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };
  for (const value of [0, 101, -1, 25.5, "75", null]) {
    assert.equal(
      appSettingsPatchSchema.safeParse({ autoCompactThresholdPercent: value }).success,
      false,
    );
    assert.equal(
      orvletWorkspaceUpdateCompactionPreferencesParamsSchema.safeParse({
        workspace,
        preferences: { thresholdPercent: value },
      }).success,
      false,
    );
    assert.equal(
      orvletSessionRuntimePreferencesResultSchema.safeParse({
        nativeSearchEnhancementsEnabled: true,
        autoCompactThresholdPercent: value,
      }).success,
      false,
    );
  }
});

test("saved preferences survive reload and change a resident runtime's next compaction decision", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-auto-compact-"));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const file = join(home, ".orvlet", "v2", "setting.json");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      recentProjects: ["/repo"],
      futureSetting: "preserve",
      autoCompactThresholdPercent: "bad",
    }),
  );
  const service = createSettingService();
  assert.equal((await service.get()).autoCompactThresholdPercent, 100);
  const sessionId = "compact-preference-session" as SessionId;
  const runtime = new AgentRuntime(
    sessionId,
    { mcp: { enabled: false } },
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => {
        throw new Error("No model request is needed to check policy admission");
      },
    },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  const admitted: number[] = [];
  // Observe the real policy's admission boundary; summarization itself is covered separately.
  internal.compactActiveConversation = async (_instructions, _trace, _events, options) => {
    admitted.push(options.autoCompactThreshold!);
    return { outcome: "skipped" } as Awaited<
      ReturnType<AgentRuntimeInternal["compactActiveConversation"]>
    >;
  };
  const context: AutoCompactLoopContext = {
    model: {
      properties: { contextWindow: 8192 },
      optionSpecs: { maxOutputTokens: { max: 8192 } },
    } as Model,
    modelStepIndex: 2,
    phase: "pre_request",
    compactReason: "context_limit",
    rapidRefill: { shouldBlock: false, consecutiveRapidRefills: 0, toolTurnsSinceCompact: 4 },
    turnRequestState: {
      outputTokenContinuationCount: 0,
      entries: [
        { message: { role: "user", content: "x".repeat(12_000) } },
        { message: { role: "assistant", content: "First reply." } },
        { message: { role: "user", content: "Continue." } },
        { message: { role: "assistant", content: "Second reply." } },
      ],
    },
  };
  const trace = createRootTraceContext({ sessionId });
  assert.equal(await internal.autoCompactIfNeeded(trace, [], undefined, context), "skipped");
  assert.deepEqual(admitted, [], "default safe budget has not been reached");
  await service.update({ autoCompactThresholdPercent: 75 });
  const reloaded = await createSettingService().get();
  assert.equal(reloaded.autoCompactThresholdPercent, 75);
  const written = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(written.recentProjects, ["/repo"]);
  assert.equal(written.futureSetting, "preserve");
  const record = { app: { runtime }, autoCompactThresholdPercent: 100 };
  const hostContext = {
    sessions: new Map([[sessionId, record]]),
    appRuntimePreferences: {},
  } as unknown as OrvletProtocolAgentServerContext;
  const update = await updateCompactionPreferences(hostContext, {
    workspace: { workspacePath: "/repo", workspaceKey: "/repo" },
    preferences: { thresholdPercent: reloaded.autoCompactThresholdPercent },
  });
  assert.equal(update.updatedSessionCount, 1);
  assert.equal(record.autoCompactThresholdPercent, 75);
  await internal.autoCompactIfNeeded(trace, [], undefined, context);
  assert.deepEqual(
    admitted,
    [3840],
    "the next evaluation admits compaction against the saved 75% budget",
  );
  assert.equal(internal.config.compact?.thresholdPercentOverride, 75);
  await assert.rejects(
    updateCompactionPreferences(hostContext, {
      workspace: { workspacePath: "/repo", workspaceKey: "/repo" },
      preferences: { thresholdPercent: 101 },
    }),
  );
  assert.equal(
    internal.config.compact?.thresholdPercentOverride,
    75,
    "invalid updates cannot mutate live policy",
  );
  await updateCompactionPreferences(hostContext, {
    workspace: { workspacePath: "/repo", workspaceKey: "/repo" },
    preferences: { thresholdPercent: 100 },
  });
  await internal.autoCompactIfNeeded(trace, [], undefined, context);
  assert.deepEqual(
    admitted,
    [3840],
    "reset restores the automatic budget for the same conversation",
  );
});

test("the compaction strategy defaults to summarize, rejects unknown values and updates a resident runtime", async (t) => {
  assert.equal(appSettingsSchema.parse({}).autoCompactStrategy, "summarize");
  assert.equal(appSettingsSchema.parse({ autoCompactStrategy: "shred" }).autoCompactStrategy, "summarize");
  assert.equal(appSettingsPatchSchema.safeParse({ autoCompactStrategy: "shred" }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ autoCompactStrategy: "truncate" }).success, true);
  const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };
  assert.equal(
    orvletWorkspaceUpdateCompactionPreferencesParamsSchema.safeParse({ workspace, preferences: {} }).success,
    false,
    "at least one preference is required",
  );
  assert.equal(
    orvletWorkspaceUpdateCompactionPreferencesParamsSchema.safeParse({ workspace, preferences: { strategy: "shred" } })
      .success,
    false,
  );
  const sessionId = "compact-strategy-session" as SessionId;
  const runtime = new AgentRuntime(
    sessionId,
    { mcp: { enabled: false } },
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => {
        throw new Error("No model request is needed");
      },
    },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  const record: Record<string, unknown> = { app: { runtime }, autoCompactThresholdPercent: 100 };
  const hostContext = {
    sessions: new Map([[sessionId, record]]),
    appRuntimePreferences: {},
  } as unknown as OrvletProtocolAgentServerContext;
  const result = await updateCompactionPreferences(hostContext, { workspace, preferences: { strategy: "ask" } });
  assert.deepEqual(result, { workspace, strategy: "ask", updatedSessionCount: 1 });
  assert.equal(internal.config.compact?.strategy, "ask");
  assert.equal(internal.config.compact?.thresholdPercentOverride, undefined, "the threshold is untouched");
  assert.equal(record.autoCompactStrategy, "ask");
  assert.equal(hostContext.appRuntimePreferences.autoCompactStrategy, "ask", "new sessions start with it");

  // Attached file budget (specs/model-context-compaction.md, "Attached file budget").
  assert.equal(appSettingsSchema.parse({}).attachmentTokenBudget, undefined, "off by default");
  assert.equal(appSettingsSchema.parse({ attachmentTokenBudget: 10 }).attachmentTokenBudget, undefined, "invalid reads as off");
  assert.equal(appSettingsPatchSchema.safeParse({ attachmentTokenBudget: null }).success, true);
  assert.equal(appSettingsPatchSchema.safeParse({ attachmentTokenBudget: 499 }).success, false);
  const budget = await updateCompactionPreferences(hostContext, { workspace, preferences: { attachmentTokenBudget: 4_000 } });
  assert.deepEqual(budget, { workspace, attachmentTokenBudget: 4_000, updatedSessionCount: 1 });
  assert.equal(internal.config.compact?.attachmentTokenBudget, 4_000);
  await updateCompactionPreferences(hostContext, { workspace, preferences: { attachmentTokenBudget: null } });
  assert.equal(internal.config.compact?.attachmentTokenBudget, undefined, "null turns it off");
  assert.equal(internal.config.compact?.strategy, "ask", "other preferences are untouched");
});
