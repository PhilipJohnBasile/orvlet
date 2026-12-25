// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/browser-account-action-approval.test.ts
// Row 1374 (Bot rules, auto-review, sensitive actions kept with the user):
// specs/browser-account-actions-v153-row-1374.md (the approver of a held account step),
// specs/approval-reviewer.md (hard limits) and specs/dots.md (a Bot task follows the same modes and
// rules as any task). Exercised through the real approver, permission service and reviewer limits.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionEventType,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type SessionEvent,
} from "@orvlet/contracts";
import type { DotSettings } from "@orvlet/shared/dots";
import { resolveDotProfileSnapshot } from "../src/agent-profile/dot-profile.ts";
import { getBrowserSiteActivity } from "../src/permission/browser-site-activity.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { decideApprovalReview } from "../src/permission/reviewer/review.ts";
import { PermissionService } from "../src/permission/service.ts";
import {
  createBrowserAccountActionApprover,
  registerBrowserAccountActionApprover,
} from "../src/tool/executor/browser-account-action-approval.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";
import { resolveBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";

const PROMPT = { kind: "password-field", origin: "https://accounts.example.test", target: "New password", step: "type into" };
const JS_CALL = { id: "call_js_1", name: "mcp__node_repl__js", input: { code: "await tab.fill('#next', 'n3w-secret')" } };
const TRACE = { traceId: "trace-1", turnId: "turn-1" } as never;

function deps(answer: (request: PermissionBrokerRequest) => Promise<PermissionBrokerResult>, mode = "yolo") {
  const requests: PermissionBrokerRequest[] = [];
  const events: SessionEvent[] = [];
  const value = {
    sessionId: "session-bot",
    turnId: "turn-1",
    getMode: () => mode,
    permissionTimeoutMs: 60_000,
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    permissionBroker: {
      requestPermission: async (request: PermissionBrokerRequest) => {
        requests.push(request);
        return answer(request);
      },
    },
  } as unknown as ToolExecutorDeps;
  return { deps: value, requests, events };
}

function payloadOf(event: SessionEvent | undefined): Record<string, unknown> {
  assert.ok(event, "an event was emitted");
  return event.payload as Record<string, unknown>;
}

const allow = async (): Promise<PermissionBrokerResult> => ({ decision: "allow", reason: "Approved once", resolvedAt: new Date() });

test("a held account step asks the user directly, as Allow once or Deny, even in Full access", async () => {
  const harness = deps(allow, "yolo");
  const approver = createBrowserAccountActionApprover(harness.deps, JS_CALL, TRACE);
  assert.equal(await approver.ask(PROMPT), true);
  const [request] = harness.requests;
  assert.equal(request?.toolName, "BrowserAccountAction");
  assert.equal(request?.ruleId, "browser.accountAction");
  assert.equal(request?.optionsPolicy, "account-action");
  assert.equal(request?.riskLevel, "high");
  assert.deepEqual(request?.suggestedPermissionUpdates, []);
  assert.deepEqual(request?.input, { accountAction: PROMPT });
  assert.equal(
    request?.reason,
    'The agent wants to type into a password field ("New password") on https://accounts.example.test. Account steps stay with you: allow this one step or deny it.',
  );
  // The step is described; what the cell would type is not part of the request.
  assert.ok(!JSON.stringify(harness.requests).includes("n3w-secret"));
  assert.deepEqual(
    harness.events.map((event) => event.type),
    [SessionEventType.PermissionRequested, SessionEventType.PermissionResolved],
    "the task shows the approval and its answer",
  );
  const requested = payloadOf(harness.events[0]);
  assert.equal(requested.optionsPolicy, "account-action");
  assert.equal(requested.toolName, "BrowserAccountAction");
  assert.equal(requested.riskLevel, "high");
  assert.equal(payloadOf(harness.events[1]).decision, "allow");
});

test("only the user's explicit allow counts", async () => {
  const answers: Array<() => Promise<PermissionBrokerResult>> = [
    async () => ({ decision: "deny", reason: "Denied by user", resolvedAt: new Date() }),
    async () => ({ decision: "allow", reason: "reviewer", resolvedAt: new Date(), reviewerApproval: { risk: "low" } } as never),
    async () => {
      throw new Error("No permission client configured for BrowserAccountAction");
    },
  ];
  for (const answer of answers) {
    const harness = deps(answer);
    assert.equal(await createBrowserAccountActionApprover(harness.deps, JS_CALL, TRACE).ask(PROMPT), false);
    assert.equal(payloadOf(harness.events.at(-1)).decision, "deny");
  }
  const cancelled = new AbortController();
  cancelled.abort();
  const harness = deps(async () => {
    throw new Error("aborted");
  });
  assert.equal(await createBrowserAccountActionApprover(harness.deps, JS_CALL, TRACE).ask(PROMPT, cancelled.signal), false);
  assert.equal(payloadOf(harness.events.at(-1)).reason, "Cancelled");
});

test("the approver exists only while a node_repl js call of the task runs", () => {
  const activity = getBrowserSiteActivity();
  const harness = deps(allow);
  assert.equal(registerBrowserAccountActionApprover(harness.deps, { ...JS_CALL, name: "Bash" }, TRACE), undefined);
  assert.equal(activity.accountActionApprover("session-bot"), undefined);
  const release = registerBrowserAccountActionApprover(harness.deps, JS_CALL, TRACE);
  assert.ok(release);
  assert.ok(activity.accountActionApprover("session-bot"));
  release();
  assert.equal(activity.accountActionApprover("session-bot"), undefined);
});

test("the auto-reviewer reviews a risky step but never answers an account step or a browser step", () => {
  const base = { riskLevel: "high" as const, workspaceRoot: "/work", homeDirectory: "/home/me" };
  const account = classifyApprovalReviewerHardLimit({
    ...base,
    toolName: "BrowserAccountAction",
    input: { accountAction: PROMPT },
    optionsPolicy: "account-action",
  });
  assert.equal(account.limited, true);
  assert.equal(account.limited && account.category, "account_change");
  const browser = classifyApprovalReviewerHardLimit({ ...base, toolName: "mcp__node_repl__js", input: JS_CALL.input });
  assert.equal(browser.limited && browser.category, "network_egress");
  // A step that runs project scripts is left to the reviewer: approved only when it judges the risk
  // low, otherwise the user is asked.
  const risky = { ...base, toolName: "Bash", input: { command: "npm test" } };
  assert.deepEqual(classifyApprovalReviewerHardLimit(risky), { limited: false });
  const verdict = (decision: string, risk: string) => JSON.stringify({ decision, risk, reason: "Runs the test script." });
  assert.equal(decideApprovalReview("auto_low_risk", risky, verdict("approve", "low")).kind, "approve");
  assert.notEqual(decideApprovalReview("auto_low_risk", risky, verdict("escalate", "high")).kind, "approve");
});

// ---------- Bot tasks follow the built-in and custom rules ----------

const BOT: DotSettings = {
  version: 1,
  enabled: true,
  name: "Juniper",
  about: "",
  goals: [],
  preferences: [],
  paused: false,
  research: { enabled: false, intervalHours: 24, allowWeb: false },
  createdAt: 1,
  updatedAt: 1,
} as DotSettings;

const BROWSER_CELL = { readOnly: false, destructive: false, needsApproval: true, sideEffectScope: "system" as const };

function botDecision(toolName: string, input: Record<string, unknown>, mode: "build" | "edit", rules: PermissionRuleset | null) {
  const snapshot = resolveDotProfileSnapshot("dot", { ok: true, settings: BOT });
  const readOnlyProfileName = snapshot.readOnly ? snapshot.name : undefined;
  const capability =
    toolName === "Bash"
      ? resolveRuntimePermissionCapability(bashToolEntry, input, { workspaceRoot: "/work", workingDirectory: "/work" })
      : BROWSER_CELL;
  return new PermissionService().checkPermission(
    { toolName, input, riskLevel: "high", mode, ...(readOnlyProfileName ? { readOnlyProfileName } : {}) },
    capability,
    rules,
    toolName === "Bash" ? resolveBashPermissionRulePolicy(input as { command: string }) : undefined,
  );
}

test("a Bot task keeps the safety guidance about accounts and passwords first", () => {
  const snapshot = resolveDotProfileSnapshot("dot", { ok: true, settings: BOT });
  assert.equal(snapshot.readOnly, false, "the Bot restricts nothing; its tasks follow the user's modes and rules");
  assert.match(snapshot.instructions, /Never handle passwords yourself; leave sign-ins and password changes to the user\./u);
});

test("a Bot task follows the built-in asks and the user's custom allow, ask and block rules", () => {
  // Built in: "Ask before changes" asks before a browser step and a change; reading runs.
  assert.equal(botDecision("mcp__node_repl__js", JS_CALL.input, "build", null).decision, "ask");
  assert.equal(botDecision("Bash", { command: "rm -rf build" }, "build", null).decision, "ask");
  assert.equal(botDecision("Bash", { command: "cat package.json" }, "build", null).decision, "allow");

  const rules: PermissionRuleset = {
    version: 1,
    deny: [{ toolName: "Bash", ruleContent: "git push:*", reason: "pushes go through review" }],
    ask: [{ toolName: "Bash", ruleContent: "cat:*" }],
    allow: [{ toolName: "mcp__node_repl__js" }],
  };
  const blocked = botDecision("Bash", { command: "git push origin main" }, "edit", rules);
  assert.equal(blocked.decision, "deny");
  assert.equal(blocked.ruleId, "rule.project.deny");
  assert.equal(blocked.reason, "Denied by your rule: pushes go through review");
  const asked = botDecision("Bash", { command: "cat package.json" }, "build", rules);
  assert.equal(asked.decision, "ask", "an ask rule asks for a step that would otherwise run");
  assert.equal(asked.ruleId, "rule.project.ask");
  const allowed = botDecision("mcp__node_repl__js", JS_CALL.input, "build", rules);
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.ruleId, "rule.project.allow");
  // Blocking the browser tool blocks the Bot's browser cells before they run.
  const browserBlocked = botDecision("mcp__node_repl__js", JS_CALL.input, "edit", { version: 1, deny: [{ toolName: "mcp__node_repl__js" }] });
  assert.equal(browserBlocked.decision, "deny");
});
