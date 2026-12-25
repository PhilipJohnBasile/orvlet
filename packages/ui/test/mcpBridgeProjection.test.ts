// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpBridgeProjection.test.ts
// specs/mcp-server-mode.md: what another app sees through "Use Orvlet from other apps" (projects,
// tasks, models) and the only first input it can produce (Ask before changes, optionally with
// plan mode), plus the pluggable knowledge search.
import assert from "node:assert/strict";
import test from "node:test";
import {
  mcpBridgeResultSchemas,
  mcpBridgeParamsSchemas,
} from "@orvlet/shared";
import type { AgentManagerGroup, AgentManagerProjectInput } from "../src/agent-manager/agentManagerModel.js";
import type { ProviderSettingsFormProvider } from "../src/lib/providerSettingsFormTypes.js";
import {
  buildMcpBridgeModels,
  buildMcpBridgeTasks,
  buildMcpBridgeUsage,
  buildMcpBridgeWorkspaces,
  findMcpBridgeProject,
  mcpBridgeFirstInput,
  projectMcpBridgeTaskOutputAndFailure,
  projectEnvironmentCallerMode,
  isDelegatedSubagentTask,
  projectLiveEnvironmentCallerMode,
} from "../src/mcp-bridge/mcpBridgeProjection.js";
import {
  createMcpBridgeKnowledgeSearch,
  getMcpBridgeKnowledgeSearch,
  localKnowledgeWorkspaces,
  registerMcpBridgeKnowledgeSearch,
} from "../src/mcp-bridge/mcpBridgeKnowledge.js";
import type { KnowledgeWorkspaceRef } from "@orvlet/shared";

const projects: AgentManagerProjectInput[] = [
  { workspacePath: "/work/app", label: "app", isNoProject: false },
  { workspacePath: "/work/app", label: "app again", isNoProject: false },
  {
    workspacePath: "/work/api",
    workspaceIdentity: "remote:ssh:box:/work/api",
    endpointKey: "remote-1",
    hostLabel: "box",
    label: "api",
    isNoProject: false,
  },
  { workspacePath: "/Users/me/.orvlet/workspace/default", label: "No project", isNoProject: true },
];

test("projects are listed by workspace key, remote ones by identity", () => {
  const workspaces = buildMcpBridgeWorkspaces(projects);
  assert.deepEqual(workspaces, [
    { name: "app", workspace: "/work/app", remote: false, noProject: false },
    { name: "api (box)", workspace: "remote:ssh:box:/work/api", remote: true, noProject: false },
    { name: "No project", workspace: "/Users/me/.orvlet/workspace/default", remote: false, noProject: true },
  ]);
  assert.ok(mcpBridgeResultSchemas["workspaces.list"].safeParse({ workspaces }).success);
  assert.equal(findMcpBridgeProject(projects, "remote:ssh:box:/work/api")?.label, "api");
  assert.equal(findMcpBridgeProject(projects, "/work/api"), undefined, "a path never matches a remote identity");
});

test("tasks come from the Agent Manager model, filtered by workspace key", () => {
  const groups = [
    {
      key: "p1",
      label: "app",
      isRemote: false,
      isNoProject: false,
      entries: [
        {
          key: "k1",
          projectKey: "p1",
          taskId: "task-1",
          workspacePath: "/work/app",
          title: "Fix\nthe build",
          status: "approval",
          since: 10.6,
          lastActivityAt: 1,
          currentTool: "Bash",
          subagents: [],
          subagentsRunning: 0,
          subagentsEnded: 0,
          workflowRuns: [],
        },
      ],
    },
    {
      key: "p2",
      label: "api",
      isRemote: true,
      isNoProject: false,
      entries: [
        {
          key: "k2",
          projectKey: "p2",
          taskId: "task-2",
          workspacePath: "/work/api",
          workspaceIdentity: "remote:ssh:box:/work/api",
          title: "",
          status: "done",
          since: 5,
          lastActivityAt: 5,
          subagents: [],
          subagentsRunning: 0,
          subagentsEnded: 0,
          workflowRuns: [],
        },
      ],
    },
  ] as unknown as AgentManagerGroup[];
  const all = buildMcpBridgeTasks(groups, "Untitled task");
  assert.equal(all.length, 2);
  assert.equal(all[0]!.title, "Fix the build");
  assert.equal(all[0]!.since, 11);
  assert.equal(all[1]!.workspace, "remote:ssh:box:/work/api");
  assert.equal(all[1]!.title, "Untitled task");
  assert.ok(mcpBridgeResultSchemas["tasks.list"].safeParse({ tasks: all }).success);
  assert.deepEqual(buildMcpBridgeTasks(groups, "Untitled", "remote:ssh:box:/work/api").map((task) => task.taskId), ["task-2"]);
  assert.deepEqual(buildMcpBridgeTasks(groups, "Untitled", "/work/api"), []);
});

test("models: enabled, executable and selectable only; no endpoint or credential", () => {
  const provider = (overrides: Partial<ProviderSettingsFormProvider>) =>
    ({
      providerId: "ollama",
      providerName: "Ollama",
      enabled: true,
      executable: true,
      hasPersonalConfig: false,
      personalConfig: {},
      config: { api: { baseUrl: "http://127.0.0.1:11434/v1" }, access: { kind: "apiKey", hasApiKey: true } },
      models: [
        { kind: "candidate", modelId: "qwen3", builtin: false, personalConfig: {}, config: {}, hasPersonalConfig: false, executable: true, selectable: true },
        { kind: "candidate", modelId: "hidden", builtin: false, personalConfig: {}, config: {}, hasPersonalConfig: false, executable: true, selectable: false },
      ],
      ...overrides,
    }) as unknown as ProviderSettingsFormProvider;
  const models = buildMcpBridgeModels([
    provider({}),
    provider({ providerId: "cloud", providerName: "Cloud", config: { api: { baseUrl: "https://api.example.com/v1" } } as never }),
    provider({ providerId: "off", enabled: false }),
  ]);
  assert.deepEqual(models, [
    { provider: "ollama", providerName: "Ollama", model: "qwen3", local: true },
    { provider: "cloud", providerName: "Cloud", model: "qwen3", local: false },
  ]);
  assert.ok(!JSON.stringify(models).includes("11434"));
});

test("a task started from another app is always Ask before changes, optionally with plan mode", () => {
  assert.deepEqual(mcpBridgeFirstInput("Fix it", "ask"), { text: "Fix it", mode: "build", planEnabled: false });
  assert.deepEqual(mcpBridgeFirstInput("Plan it", "plan"), { text: "Plan it", mode: "build", planEnabled: true });
  for (const mode of ["edit", "yolo", "auto", "build"]) {
    assert.equal(
      mcpBridgeParamsSchemas["tasks.start"].safeParse({ workspace: "/w", prompt: "x", mode }).success,
      false,
      `${mode} is refused`,
    );
  }
});

test("knowledge search is available only while registered", async () => {
  assert.equal(getMcpBridgeKnowledgeSearch(), null);
  const unregister = registerMcpBridgeKnowledgeSearch(async (query) => [{ title: "Notes", snippet: query }]);
  const search = getMcpBridgeKnowledgeSearch();
  assert.ok(search);
  assert.deepEqual(await search("hello", 5, new AbortController().signal), [{ title: "Notes", snippet: "hello" }]);
  unregister();
  assert.equal(getMcpBridgeKnowledgeSearch(), null);
});

test("the registered knowledge search passes only projects on the local Host and cites results", async () => {
  const windowProjects = [
    { workspacePath: "/work/app" },
    { workspacePath: "/work/app", workspaceIdentity: "  " },
    { workspacePath: "/work/tree", workspaceIdentity: "worktree:/work/tree" },
    // A remote project whose path equals a local one must never be passed.
    { workspacePath: "/work/app", workspaceIdentity: "remote:ssh:box:/work/app", endpointKey: "ssh-1" },
    { workspacePath: "/srv/api", endpointKey: "ssh-1" },
  ];
  assert.deepEqual(localKnowledgeWorkspaces(windowProjects), [
    { workspacePath: "/work/app" },
    { workspacePath: "/work/tree", workspaceIdentity: "worktree:/work/tree" },
  ]);
  const seen: Array<{ workspaces: KnowledgeWorkspaceRef[]; query: string; limit?: number }> = [];
  const search = createMcpBridgeKnowledgeSearch(
    {
      async searchForMcpBridge(request) {
        seen.push(request);
        return {
          method: "bm25",
          collections: [{ id: "kc_1", name: "Manuals" }],
          results: [
            { collectionId: "kc_1", collectionName: "Manuals", path: "/notes/a.pdf", page: 2, startLine: 1, endLine: 4, heading: "Setup", score: 1.5, text: "Plug it in." },
            { collectionId: "kc_1", collectionName: "Manuals", path: "/notes/b.md", startLine: 7, endLine: 7, score: 0.5, text: "Done." },
          ],
        };
      },
    },
    () => windowProjects,
  );
  assert.deepEqual(await search("setup", 5, new AbortController().signal), [
    { title: "Manuals › Setup", source: "/notes/a.pdf, page 2, lines 1–4", snippet: "Plug it in.", score: 1.5 },
    { title: "Manuals", source: "/notes/b.md, line 7", snippet: "Done.", score: 0.5 },
  ]);
  assert.equal(seen[0]?.workspaces.length, 2);
  assert.equal(seen[0]?.query, "setup");
  assert.equal(seen[0]?.limit, 5);
  // Only remote projects: the Host searches global collections only (no workspace refs).
  const remoteOnly = createMcpBridgeKnowledgeSearch(
    { searchForMcpBridge: async (request) => (seen.push(request), { method: "bm25", collections: [], results: [] }) },
    () => [{ workspacePath: "/srv/api", endpointKey: "ssh-1" }],
  );
  assert.deepEqual(await remoteOnly("x", 3, new AbortController().signal), []);
  assert.deepEqual(seen[1]?.workspaces, []);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(search("setup", 5, aborted.signal));
});

test("usage keeps only bounded summary and per-model counts, never credentials or titles", () => {
  type Snapshot = import("@orvlet/shared").AppUsageSnapshot;
  const models = Array.from({ length: 25 }, (_, index) => ({
    modelId: index === 0 ? null : `model-${index}`,
    totalTokens: 100 - index,
    inputTokens: 60,
    outputTokens: 40,
    requestCount: 3,
    share: 0.1,
    costUsd: 0.25,
  }));
  const snapshot = {
    range: "30d",
    generatedAt: 1_700_000_000_000,
    timeZone: "UTC",
    source: "agent-db",
    summary: {
      totalTokens: 2000, inputTokens: 1200, outputTokens: 800, reasoningTokens: 10,
      cacheCreationTokens: 5, cacheReadTokens: 300, cacheHitRate: 0.2, totalSessions: 4,
      totalTurns: 9, toolCallCount: 12, toolErrorRate: 0, modelErrorRate: 0,
      avgTimeToFirstTokenMs: null, avgTurnDurationMs: null, activeDays: 2, currentStreakDays: 1,
      longestSessionMs: 1000, longestStreakDays: 1, peakDayTokens: 900, favoriteModel: null,
      costUsd: 1.5, unpricedTokens: 40,
    },
    heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
    dailyModelUsage: [],
    models,
    tools: [{ toolName: "SecretTool", callCount: 1, errorCount: 0, errorRate: 0, avgDurationMs: null }],
    topTasks: [{
      sessionId: "s1", title: "Private task title", directory: "/work/app", totalTokens: 5,
      requestCount: 1, costUsd: null, unpricedTokens: 0, lastActiveAt: 1,
    }],
  } as unknown as Snapshot;
  const providers = Array.from({ length: 20 }, (_, index) => ({
    providerId: `provider-${index}`,
    credentialRef: "cred-secret-ref",
    observedAt: "2026-01-01T00:00:00.000Z",
    httpStatus: 200,
    windows: [{ name: "requests", limit: 100, remaining: 90, resetAt: "2026-01-01T01:00:00.000Z" }],
  })) as unknown as import("@orvlet/shared/provider-rate-limits").ProviderRateLimitSnapshot[];

  const usage = buildMcpBridgeUsage(snapshot, providers);
  assert.ok(mcpBridgeResultSchemas["usage.read"].safeParse(usage).success, "the projection fits the bridge schema");
  assert.equal(usage.summary.totalTokens, 2000);
  assert.equal(usage.summary.costUsd, 1.5);
  assert.equal(usage.models.length, 20, "models are capped at the bridge bound");
  assert.equal(usage.models[0]?.model, "unknown", "an unattributed model is named, not dropped");
  assert.equal(usage.rateLimits?.providers.length, 16, "providers are capped at the bridge bound");
  const text = JSON.stringify(usage);
  assert.ok(!text.includes("cred-secret-ref"), "no credential reference leaves the app");
  assert.ok(!text.includes("Private task title"), "no task title leaves the app");
  assert.ok(!text.includes("SecretTool"), "no tool usage leaves the app");
  assert.ok(!("rateLimitsNote" in usage));

  const noted = buildMcpBridgeUsage(snapshot, undefined, "No provider has reported rate limits since the agent started.");
  assert.ok(!("rateLimits" in noted));
  assert.match(noted.rateLimitsNote ?? "", /No provider/u);
  assert.ok(mcpBridgeParamsSchemas["usage.read"].safeParse({ range: "7d" }).success);
  assert.ok(!mcpBridgeParamsSchemas["usage.read"].safeParse({ range: "90d" }).success);
});

test("mcpBridgeFirstInput carries outputSchema and projectMcpBridgeTaskOutputAndFailure reads latest turn output & failure", () => {
  const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
  const first = mcpBridgeFirstInput("Check", "plan", undefined, schema);
  assert.deepEqual(first, { text: "Check", mode: "build", planEnabled: true, outputSchema: schema });

  type Snapshot = import("@orvlet/shared/orvlet-protocol-v4").ConversationSnapshot;
  const completedSnapshot = {
    control: { phase: "completedSuccess", lastError: null },
    interruption: null,
    rows: {
      window: [
        { kind: "turnHeader", rowId: 1, turnId: "t1", executionKind: "agent", structuredOutput: { ok: false } },
        { kind: "turnHeader", rowId: 2, turnId: "t2", executionKind: "agent", structuredOutput: { ok: true } },
        { kind: "turnHeader", rowId: 3, turnId: "t3", executionKind: "controlOnly" },
      ],
    },
  } as unknown as Snapshot;
  assert.deepEqual(projectMcpBridgeTaskOutputAndFailure(completedSnapshot), { output: { ok: true } });

  const failedSnapshot = {
    control: { phase: "error", lastError: { message: "Model quota exhausted" } },
    interruption: null,
    rows: { window: [{ kind: "turnHeader", rowId: 1, turnId: "t1", executionKind: "agent" }] },
  } as unknown as Snapshot;
  assert.deepEqual(projectMcpBridgeTaskOutputAndFailure(failedSnapshot), {
    latestRunFailureReason: "Model quota exhausted",
  });
});

test("environment changes require a running primary task or goal continuation", () => {
  const groups = [{ entries: [{ subagents: [{ childSessionId: "child" }] }] }] as unknown as AgentManagerGroup[];
  const mode = (id: string, phase: string, ...kinds: string[]) => projectLiveEnvironmentCallerMode({
    config: { mode: "edit" },
    control: { phase, activeWorks: kinds.map((kind) => ({ kind, startedAt: 1 })) },
  } as unknown as Parameters<typeof projectLiveEnvironmentCallerMode>[0], isDelegatedSubagentTask(id, groups));
  assert.equal(mode("root", "running", "primaryTurn"), "default");
  assert.equal(mode("root", "running", "goalContinuation"), "default");
  assert.equal(mode("child", "running", "primaryTurn"), "read-only");
  assert.equal(mode("root", "prewarming", "primaryTurn"), "read-only");
  assert.equal(mode("root", "completedSuccess", "compact"), "read-only");
  assert.equal(mode("root", "running", "foregroundSubagent", "compact"), "read-only");
  assert.equal(mode("root", "running"), "read-only");
});

test("environment writes use effective task restrictions without exposing the profile", () => {
  const classify = projectEnvironmentCallerMode;
  assert.equal(classify({ mode: "build" }), "default");
  assert.equal(classify({ mode: "ask" }), "default");
  assert.equal(classify({ mode: "yolo" }), "full-access");
  assert.equal(classify({ mode: "build", planEnabled: true }), "plan");
  assert.equal(classify({ mode: "plan", planEnabled: false }), "plan");
  assert.equal(classify({ mode: "unknown" }), "read-only");
  assert.equal(classify({ mode: "edit" }), "default");
  assert.equal(classify({ mode: "autoEdit" }), "default");
  assert.equal(classify({ mode: "turbo" }), "full-access");
  assert.equal(classify({ mode: "auto" }), "read-only");
  for (const id of ["reviewer", "dot-research", "unknown", "custom:x"]) {
    assert.equal(classify({ mode: "turbo", agentProfile: { id, name: "Default" } }), "read-only");
  }
  for (const id of ["default", "orchestrator", "dot", "planner"]) {
    assert.equal(classify({ mode: "edit", planEnabled: false, agentProfile: { id, name: "Assistant" } }), "default");
  }
  assert.equal(classify({ mode: "yolo", agentProfile: { id: "planner", name: "Planner" } }), "plan");
  for (const id of ["read-only", "workspace", "custom"]) {
    assert.equal(classify({ mode: "yolo", permissionProfile: { id, name: "Full access" } }), "read-only");
  }
  const permissionProfile = { id: "full-access", name: "Full access" };
  assert.equal(classify({ mode: "yolo", permissionProfile, planEnabled: true }), "plan");
  assert.equal(classify({ mode: "unknown", permissionProfile }), "read-only");
  assert.equal(classify({ mode: "yolo", permissionProfile }), "full-access");
  assert.equal(classify({ mode: "build", externalAgent: { id: "external", title: "Assistant", executionRole: "text-only" } }), "read-only");
});

test("environment writes respect the reported external mode and any narrower native restrictions", () => {
  const classify = projectEnvironmentCallerMode;
  const agent = { id: "external", title: "Assistant" };
  const option = (currentValue: string) => ({
    category: "mode" as const, id: "mode", name: "Mode", currentValue, values: [{ id: currentValue, name: "Mode" }],
  });
  const build = option("build");
  for (const options of [undefined, [], [build, build], [option("ask")], [option("read-only")], [option("unknown")], [{ ...build, values: [] }]]) {
    assert.equal(classify({ mode: "yolo", externalAgent: { ...agent, options } }), "read-only");
  }
  const externalAgent = { ...agent, options: [build] };
  assert.equal(classify({ mode: "build", externalAgent: { ...agent, options: [option("plan")] } }), "plan");
  assert.equal(classify({ mode: "build", externalAgent: { ...externalAgent, selectedOptions: { mode: "plan" } } }), "read-only");
  assert.equal(classify({ mode: "build", externalAgent: { ...externalAgent, executionRole: "read-only" } }), "read-only");
  assert.equal(classify({ mode: "build", externalAgent: { ...agent, options: [option("turbo")] } }), "default");
  assert.equal(classify({ mode: "auto", externalAgent }), "read-only");
  assert.equal(classify({ mode: "turbo", externalAgent }), "default");
  assert.equal(classify({ mode: "turbo", externalAgent: { ...agent, options: [option("turbo")] } }), "full-access");
});
