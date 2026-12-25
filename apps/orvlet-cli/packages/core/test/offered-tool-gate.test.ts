// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/offered-tool-gate.test.ts
// Only offered tools run (specs/tool-approvals.md): a model tool call is executed only when its
// tool was offered to the model for that request. A registered tool that the step's list left out
// (profile allowlist, Compact/Minimal subset, plan mode, subagent ceiling, hidden or deferred
// tools) is refused with a tool error before hooks, permissions or the handler run. Offered tools
// still go through the permission flow, and calls the runtime makes itself are unaffected.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionEventType,
  type CollaborationMode,
  type ModelToolContract,
  type PermissionBrokerRequest,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import {
  applyMainAgentProfileToolLists,
  constrainChildToolListsToParent,
  resolveMainAgentProfileSnapshot,
} from "../src/agent-profile/main-agent-profile.ts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveOfferedToolNames } from "../src/runtime/helpers/tool-search.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;

function fakeTool(
  name: string,
  runs: string[],
  options: { needsApproval?: boolean; metadata?: Record<string, unknown> } = {},
): ToolEntry {
  const needsApproval = options.needsApproval === true;
  return {
    capability: `Fake ${name}`,
    metadata: {
      ...options.metadata,
      name,
      description: `Fake ${name} tool.`,
      readOnly: !needsApproval,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: needsApproval ? "workspace" : "none",
      riskLevel: needsApproval ? "medium" : "low",
      needsApproval,
    },
    inputSchema: OBJECT_SCHEMA,
    handler: async () => {
      runs.push(name);
      return { ok: true };
    },
  } as unknown as ToolEntry;
}

function executor(mode: CollaborationMode = "yolo") {
  const runs: string[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const events: SessionEvent[] = [];
  const warnings: { message: string; context: unknown }[] = [];
  const registry = createToolRegistry();
  for (const name of ["Read", "Glob", "Agent", "ExitPlanMode", "mcp__docs__search", "mcp__docs__fetch"]) {
    registry.register(fakeTool(name, runs));
  }
  registry.register(fakeTool("Write", runs, { needsApproval: true }));
  // Hidden tools: a compatibility name of Agent, and an MCP App tool only its app may call.
  registry.register(fakeTool("Task", runs, { metadata: { providerVisible: false, compatibilityAliasOf: "Agent" } }));
  registry.register(fakeTool("mcp__app__refresh", runs, { metadata: { providerVisible: false } }));
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: "allow", reason: "Approved once" };
      },
    },
    emitEvent: async (event) => {
      events.push(event);
    },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      error: () => undefined,
      warn: (message: string, context?: unknown) => warnings.push({ message, context }),
    } as never,
    sessionId: "session" as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode,
  });
  return {
    runs,
    requests,
    events,
    warnings,
    call: (name: string, offered?: Iterable<string>) =>
      instance.execute(
        { id: `call_${name}`, name, input: {} },
        offered === undefined ? {} : { offeredToolNames: new Set(offered) },
      ),
  };
}

async function expectRefused(
  harness: ReturnType<typeof executor>,
  name: string,
  offered: Iterable<string>,
) {
  const runsBefore = harness.runs.length;
  const startsBefore = started(harness, name);
  const errorsBefore = harness.events.filter((event) => event.type === SessionEventType.ToolCallError).length;
  const result = await harness.call(name, offered);
  assert.equal(result.success, false, `${name} must not succeed`);
  assert.equal(result.error?.message, `Tool ${name} is not available in this session.`);
  assert.match(String(result.modelContent), new RegExp(`Tool ${name} is not available in this session`, "u"));
  assert.equal(harness.runs.length, runsBefore, `${name} must not run`);
  assert.equal(started(harness, name), startsBefore, `${name} must not start`);
  assert.equal(
    harness.events.filter((event) => event.type === SessionEventType.ToolCallError).length,
    errorsBefore + 1,
    "the refusal settles the tool row",
  );
}

function started(harness: ReturnType<typeof executor>, name: string): number {
  return harness.events.filter(
    (event) =>
      event.type === SessionEventType.ToolCallStarted && (event.payload as { toolName?: string }).toolName === name,
  ).length;
}

test("a registered tool that was not offered is refused before permissions and never runs", async () => {
  const harness = executor("yolo");
  await expectRefused(harness, "Agent", ["Glob", "Read"]);
  assert.equal(harness.requests.length, 0, "nothing is asked");
  assert.ok(
    harness.warnings.some(
      (warning) => (warning.context as { event?: string }).event === "tool.call.not_offered",
    ),
    "the refusal is logged",
  );
});

test("an offered tool runs, and an offered tool that needs approval still asks", async () => {
  const harness = executor("build");
  const read = await harness.call("Read", ["Read", "Write"]);
  assert.equal(read.success, true);
  assert.deepEqual(harness.runs, ["Read"]);
  const write = await harness.call("Write", ["Read", "Write"]);
  assert.equal(write.success, true);
  assert.equal(harness.requests.length, 1, "the permission flow still runs for offered tools");
  assert.deepEqual(harness.runs, ["Read", "Write"]);
  await expectRefused(harness, "Write", ["Read"]);
  assert.equal(harness.requests.length, 1, "an unoffered tool is never asked about");
});

test("calls the runtime makes itself (no offered set) are unaffected", async () => {
  const harness = executor("yolo");
  const result = await harness.call("Agent");
  assert.equal(result.success, true);
  assert.deepEqual(harness.runs, ["Agent"]);
});

function contracts(names: readonly string[]): ModelToolContract[] {
  return names.map((name) => ({ name, description: `${name} tool`, inputSchema: OBJECT_SCHEMA }) as ModelToolContract);
}

test("each tool-list narrowing is enforced when the model calls a tool outside it", async () => {
  const registered = ["Read", "Glob", "Agent", "ExitPlanMode", "Write"];
  const cases: { label: string; offered: readonly string[]; refused: string }[] = [];

  // A custom main-agent profile offering only Glob and Read (the observed case).
  const profile = resolveMainAgentProfileSnapshot("custom:finder", [
    {
      name: "finder",
      description: "Finds files",
      tools: ["Glob", "Read"],
      prompt: "Find files.",
      source: "project",
    } as never,
  ]);
  assert.ok(profile);
  const profileLists = applyMainAgentProfileToolLists({}, profile);
  cases.push({
    label: "profile allowlist",
    offered: registered.filter((name) => profileLists.toolAllowlist?.includes(name) ?? true),
    refused: "Agent",
  });

  // Compact and Minimal subsets; ExitPlanMode only while plan mode is on.
  const compact = selectPromptProfileTools(contracts(registered), { profile: "compact", planEnabled: false });
  cases.push({ label: "compact subset", offered: compact.map((tool) => tool.name), refused: "Agent" });
  cases.push({ label: "plan mode off", offered: compact.map((tool) => tool.name), refused: "ExitPlanMode" });
  const minimal = selectPromptProfileTools(contracts(registered), { profile: "minimal", planEnabled: false });
  cases.push({ label: "minimal subset", offered: minimal.map((tool) => tool.name), refused: "Agent" });

  // A subagent whose own list asks for more than the parent's ceiling.
  const child = constrainChildToolListsToParent(
    { toolAllowlist: ["Read", "Glob"] },
    { toolAllowlist: ["Read", "Write"] },
  );
  cases.push({
    label: "subagent ceiling",
    offered: registered.filter((name) => child.toolAllowlist?.includes(name) ?? true),
    refused: "Write",
  });

  for (const entry of cases) {
    assert.ok(!entry.offered.includes(entry.refused), `${entry.label}: ${entry.refused} is not offered`);
    const harness = executor("yolo");
    await expectRefused(harness, entry.refused, entry.offered);
  }
});

test("deferred tools count as offered only while ToolSearch is offered, and hidden tools never do", async () => {
  const deferred = contracts(["mcp__docs__search", "mcp__docs__fetch"]);
  const withSearch = resolveOfferedToolNames(contracts(["Read", "ToolSearch"]), deferred, new Set(["mcp__docs__fetch"]));
  assert.deepEqual([...withSearch].sort(), ["Read", "ToolSearch", "mcp__docs__search"]);
  const withoutSearch = resolveOfferedToolNames(contracts(["Read"]), deferred);
  assert.deepEqual([...withoutSearch], ["Read"]);

  const harness = executor("yolo");
  assert.equal((await harness.call("mcp__docs__search", withSearch)).success, true, "a deferred tool runs by exact name");
  await expectRefused(harness, "mcp__docs__fetch", withSearch);
  await expectRefused(harness, "mcp__docs__search", withoutSearch);
});

test("hidden tools: a compatibility name follows its tool, an app-only MCP tool never runs for the model", async () => {
  const harness = executor("yolo");
  assert.equal((await harness.call("Task", ["Read", "Agent"])).success, true, "Task runs while Agent is offered");
  await expectRefused(harness, "Task", ["Read", "Glob"]);
  await expectRefused(harness, "mcp__app__refresh", ["Read", "Agent"]);
  // The app itself calls it without an offered set (specs/mcp-apps.md).
  assert.equal((await harness.call("mcp__app__refresh")).success, true);
});
