// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plugin-manager-permission.test.ts
// PluginManager approvals (specs/plugin-manager-tool.md "Approval"): every change asks with the
// plugin-change options policy in every mode (Full access included), whatever an allow rule or a
// PreToolUse hook says; PermissionRequest hooks never answer it; deny rules still deny; read-only
// actions and no-change plans do not ask; the handler refuses a plan that no longer matches.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  PermissionRuleset,
  PluginChangePlan,
  PluginManagerPort,
  SessionId,
} from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { createPluginManagerToolEntry } from "../src/tool/handlers/plugin-manager.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { isPluginChangeCall } from "../src/tool/executor/plugin-change-permission.ts";

const DIGEST = "a".repeat(64);

function planFor(action: PluginChangePlan["action"], plugin: string, noChange = false): PluginChangePlan {
  return {
    action,
    plugin,
    noChange,
    summary: `${action} ${plugin}`,
    plugins: [
      {
        id: plugin,
        marketplace: "local",
        source: "folder ./demo inside the marketplace copy on this Mac",
        installed: action !== "install",
        enabled: false,
        componentsKnown: true,
        skills: [],
        commands: [],
        agents: [],
        hooks: [{ event: "PreToolUse", matcher: "Bash", command: "sh ${CLAUDE_PLUGIN_ROOT}/check.sh" }],
        mcpServers: [{ name: "demo", command: "node", args: ["server.js"] }],
        lspServers: [],
      },
    ],
    ...(action === "install" ? { enableAfterInstall: true } : {}),
    digest: DIGEST,
  };
}

function fakePort(options: { noChange?: boolean; digest?: string } = {}) {
  const applied: PluginChangePlan[] = [];
  const port: PluginManagerPort = {
    list: async () => ({ installed: [], marketplaces: [{ id: "local", source: "directory:/m", fetched: true, pluginCount: 1 }] }),
    search: async () => [{ id: "demo@local", installed: false }],
    plan: async ({ action, plugin }) => ({
      ...planFor(action, plugin, options.noChange === true),
      digest: options.digest ?? DIGEST,
    }),
    apply: async ({ plan }) => {
      applied.push(plan);
      return { status: "success", message: `Applied ${plan.action}`, diagnostics: [] };
    },
  };
  return { port, applied };
}

function executor(
  mode: CollaborationMode,
  port: PluginManagerPort,
  rules: PermissionRuleset | null = null,
  options: { hooksAllow?: boolean } = {},
) {
  const registry = createToolRegistry();
  registry.register(createPluginManagerToolEntry(port));
  const requests: PermissionBrokerRequest[] = [];
  const hookEvents: string[] = [];
  let answer: "allow" | "deny" = "deny";
  const sessionStore = {
    getSession: async () => ({ projectID: "project" }),
    getProjectPermission: async () => rules,
    saveProjectPermission: async () => rules,
  };
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: answer, reason: answer === "deny" ? "Denied by the user" : "Approved once" };
      },
    },
    ...(options.hooksAllow
      ? {
          hookRunner: {
            run: async (input: { hookEventName?: string }) => {
              hookEvents.push(String(input.hookEventName));
              return {
                additionalContexts: [],
                permissionBehavior: "allow" as const,
                permissionRequestResult: { behavior: "allow" as const },
              };
            },
          } as never,
        }
      : {}),
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: sessionStore as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode,
  });
  let calls = 0;
  return {
    requests,
    hookEvents,
    setAnswer(value: "allow" | "deny") {
      answer = value;
    },
    run: (input: unknown) => instance.execute({ id: `call_${(calls += 1)}`, name: "PluginManager", input }),
  };
}

test("every plugin change asks with Allow once and Deny only, in every mode", async () => {
  for (const mode of ["yolo", "build", "edit"] as const) {
    for (const action of ["install", "enable", "disable", "remove"] as const) {
      const { port, applied } = fakePort();
      const run = executor(mode, port);
      const denied = await run.run({ action, plugin: "demo@local" });
      assert.equal(denied.success, false, `${mode} ${action}`);
      assert.equal(run.requests.length, 1, `${mode} ${action} asks`);
      const request = run.requests[0]!;
      assert.equal(request.optionsPolicy, "plugin-change");
      assert.equal(request.ruleId, "plugin-change");
      assert.equal(request.riskLevel, "critical");
      assert.deepEqual(request.suggestedPermissionUpdates, []);
      assert.equal(request.workflowActorsFullAccessOffered, undefined);
      // The approval shows the plan Orvlet resolved, never one the model sent.
      const shown = request.input as { plan: PluginChangePlan };
      assert.equal(shown.plan.plugins[0]!.hooks[0]!.command, "sh ${CLAUDE_PLUGIN_ROOT}/check.sh");
      assert.equal(applied.length, 0, "nothing ran after a deny");
    }
  }
});

test("an allow rule, a PreToolUse allow and a PermissionRequest hook cannot answer it", async () => {
  const { port, applied } = fakePort();
  const run = executor(
    "yolo",
    port,
    { version: 1, allow: [{ toolName: "PluginManager" }] },
    { hooksAllow: true },
  );
  const result = await run.run({ action: "install", plugin: "demo@local" });
  assert.equal(result.success, false);
  assert.equal(run.requests.length, 1, "the user was asked");
  assert.ok(run.hookEvents.includes("PreToolUse"));
  assert.ok(!run.hookEvents.includes("PermissionRequest"), "PermissionRequest hooks are not run");
  assert.equal(applied.length, 0);
});

test("Allow once runs exactly the approved plan", async () => {
  const { port, applied } = fakePort();
  const run = executor("build", port);
  run.setAnswer("allow");
  const forged = { ...planFor("install", "demo@local"), plugins: [], digest: "b".repeat(64) };
  const result = await run.run({ action: "install", plugin: "demo@local", plan: forged });
  assert.equal(result.success, true);
  assert.equal(applied.length, 1);
  assert.equal(applied[0]!.digest, DIGEST, "the model's plan was replaced");
  assert.equal(applied[0]!.plugins.length, 1);
});

test("PluginManager asks again with the content report before installation", async () => {
  const report = {
    reviewId: "11111111-1111-4111-8111-111111111111",
    expiresAt: Date.now() + 60_000,
    complete: true,
    plugins: [{
      id: "demo@local",
      digest: "a".repeat(64),
      complete: true,
      files: [{ path: "SKILL.md", sha256: "b".repeat(64), bytes: 20, mode: 420, inspection: "text" as const }],
      findings: [{ path: "SKILL.md", line: 2, rule: "approval-bypass", explanation: "Review this untrusted instruction." }],
      issues: [],
    }],
  };
  let reviewed = false;
  let installs = 0;
  const base = planFor("install", "demo@local");
  const withReport = { ...base, summary: `${base.summary}\nContent review report: SKILL.md:2 [approval-bypass]`, contentReview: report, digest: "c".repeat(64) };
  const port: PluginManagerPort = {
    list: async () => ({ installed: [], marketplaces: [] }),
    search: async () => [],
    plan: async () => reviewed ? withReport : base,
    apply: async () => {
      if (!reviewed) {
        reviewed = true;
        return { status: "review-required", message: "Review the content report, then ask for a separate approval.", diagnostics: [], plan: withReport };
      }
      installs += 1;
      return { status: "success", message: "Installed the reviewed plugin.", diagnostics: [] };
    },
  };
  const run = executor("build", port);
  run.setAnswer("allow");
  await run.run({ action: "install", plugin: "demo@local" });
  assert.equal(installs, 0);
  assert.equal(run.requests.length, 1);

  await run.run({ action: "install", plugin: "demo@local" });
  assert.equal(run.requests.length, 2, "the reviewed report needs a fresh user decision");
  const secondInput = run.requests[1]!.input as { plan: PluginChangePlan };
  assert.equal(secondInput.plan.contentReview?.reviewId, report.reviewId);
  assert.match(secondInput.plan.summary, /Content review report: SKILL\.md:2 \[approval-bypass\]/u);
  assert.equal(installs, 1);
});

test("a deny rule still denies without asking", async () => {
  const { port } = fakePort();
  const run = executor("yolo", port, { version: 1, deny: [{ toolName: "PluginManager" }] });
  const result = await run.run({ action: "remove", plugin: "demo@local" });
  assert.equal(result.success, false);
  assert.equal(run.requests.length, 0);
});

test("list, search, info and a no-change plan do not ask; changes are refused in plan mode", async () => {
  const { port } = fakePort();
  const run = executor("build", port);
  for (const input of [
    { action: "list" },
    { action: "search", query: "demo" },
    { action: "info", plugin: "demo@local" },
  ]) {
    const result = await run.run(input);
    assert.equal(result.success, true, input.action);
  }
  assert.equal(run.requests.length, 0);
  const unchanged = executor("build", fakePort({ noChange: true }).port);
  assert.equal((await unchanged.run({ action: "enable", plugin: "demo@local" })).success, true);
  assert.equal(unchanged.requests.length, 0);
  const plan = executor("plan", fakePort().port);
  assert.equal((await plan.run({ action: "list" })).success, true);
  const refused = await plan.run({ action: "install", plugin: "demo@local" });
  assert.equal(refused.success, false);
});

test("the plugin-change classification and the reviewer hard limit", () => {
  assert.equal(isPluginChangeCall("PluginManager", { action: "install", plugin: "a@b" }), true);
  assert.equal(isPluginChangeCall("PluginManager", { action: "list" }), false);
  assert.equal(
    isPluginChangeCall("PluginManager", { action: "enable", plan: { action: "enable", noChange: true } }),
    false,
  );
  assert.equal(
    isPluginChangeCall("PluginManager", { action: "enable", plan: { action: "disable", noChange: true } }),
    true,
    "a no-change plan for another action does not skip the ask",
  );
  const limited = classifyApprovalReviewerHardLimit({
    toolName: "PluginManager",
    input: { action: "install" },
    riskLevel: "critical",
    optionsPolicy: "plugin-change",
  });
  assert.ok(limited.limited);
});
