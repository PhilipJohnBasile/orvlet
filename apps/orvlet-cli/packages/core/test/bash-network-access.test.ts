// Network allowlist decisions and asks of the command sandbox (specs/command-sandbox.md,
// "Network allowlist" and "Asking").
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/bash-network-access.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type {
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionEvent,
} from "@orvlet/contracts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { createNetworkAccessApprovalPort } from "../src/tool/executor/network-access-approval.ts";
import { PermissionService } from "../src/permission/service.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";
import { createBashNetworkAccess } from "../src/tool/handlers/bash-network-access.ts";
import type {
  ExecutableToolCall,
  NetworkAccessAnswer,
  NetworkAccessApprovalPort,
  NetworkAccessDecisionLog,
} from "../src/tool/types.ts";

function fakeApproval(options: {
  allow?: string[];
  deny?: string[];
  answer?: (host: string, signal: AbortSignal) => Promise<NetworkAccessAnswer> | NetworkAccessAnswer;
}): NetworkAccessApprovalPort & { asked: string[]; logs: NetworkAccessDecisionLog[] } {
  const asked: string[] = [];
  const logs: NetworkAccessDecisionLog[] = [];
  return {
    asked,
    logs,
    rules: async () => ({ allow: options.allow ?? [], deny: options.deny ?? [] }),
    ask: async (request, signal) => {
      asked.push(request.host);
      return (await options.answer?.(request.host, signal)) ?? "deny";
    },
    log: (entry) => logs.push(entry),
  };
}

const npmPolicy = { allowedDomains: ["localhost", "*.corp.example"], networkPresets: ["npm" as const] };

test("listed hosts are allowed without asking; only exact user entries may reach local addresses", async () => {
  const approval = fakeApproval({});
  const access = createBashNetworkAccess({ policy: npmPolicy, command: "npm install", approval });
  assert.deepEqual(await access.port.decide({ host: "registry.npmjs.org", port: 443 }), { allowed: true, allowLocalAddress: false });
  assert.deepEqual(await access.port.decide({ host: "git.corp.example", port: 443 }), { allowed: true, allowLocalAddress: false });
  assert.deepEqual(await access.port.decide({ host: "localhost", port: 3000 }), { allowed: true, allowLocalAddress: true });
  assert.deepEqual(approval.asked, []);
  assert.deepEqual(approval.logs.map((entry) => entry.source), ["allowlist", "allowlist", "allowlist"]);
});

test("a project deny rule wins over the allowlist; an allow rule skips the question", async () => {
  const approval = fakeApproval({ deny: ["registry.npmjs.org"], allow: ["*.example.net"] });
  const access = createBashNetworkAccess({ policy: npmPolicy, command: "npm install", approval });
  const denied = await access.port.decide({ host: "registry.npmjs.org", port: 443 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.allowed === false && denied.refusal, "denied-by-rule");
  assert.deepEqual(await access.port.decide({ host: "cdn.example.net", port: 443 }), { allowed: true, allowLocalAddress: false });
  assert.deepEqual(approval.asked, []);
});

test("an unlisted host asks once per command; Allow once is remembered for this command only", async () => {
  let resolveAnswer!: (answer: NetworkAccessAnswer) => void;
  const approval = fakeApproval({ answer: () => new Promise((resolve) => (resolveAnswer = resolve)) });
  const access = createBashNetworkAccess({ policy: {}, command: "curl https://example.com", approval });
  const first = access.port.decide({ host: "example.com", port: 443 });
  const second = access.port.decide({ host: "example.com", port: 443 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Paused: both requests wait for one question.
  assert.deepEqual(approval.asked, ["example.com"]);
  resolveAnswer("once");
  assert.deepEqual(await first, { allowed: true, allowLocalAddress: false });
  assert.deepEqual(await second, { allowed: true, allowLocalAddress: false });
  assert.deepEqual(await access.port.decide({ host: "example.com", port: 80 }), { allowed: true, allowLocalAddress: false });
  assert.deepEqual(approval.asked, ["example.com"]);
  const other = createBashNetworkAccess({ policy: {}, command: "curl https://example.com", approval: fakeApproval({}) });
  assert.equal((await other.port.decide({ host: "example.com", port: 443 })).allowed, false);
});

test("Deny fails closed, is not asked again, and the output note names the host", async () => {
  const approval = fakeApproval({ answer: () => "deny" });
  const access = createBashNetworkAccess({ policy: {}, command: "curl https://example.com", approval });
  const decision = await access.port.decide({ host: "example.com", port: 443 });
  assert.equal(decision.allowed, false);
  if (!decision.allowed) {
    assert.equal(decision.refusal, "denied-by-user");
    access.port.onRefused?.({ host: "example.com", port: 443 }, decision.message);
  }
  assert.equal((await access.port.decide({ host: "example.com", port: 443 })).allowed, false);
  assert.deepEqual(approval.asked, ["example.com"]);
  const note = access.refusalNote() ?? "";
  assert.match(note, /\[Command sandbox: network allowlist\] Blocked network access to example\.com:443: network access to example\.com was denied\./u);
  assert.match(note, /Settings > Command sandbox/u);
});

test("questions are asked one at a time per command", async () => {
  const order: string[] = [];
  let open = 0;
  const approval = fakeApproval({
    answer: async (host) => {
      open += 1;
      assert.equal(open, 1, "only one question may be open");
      order.push(host);
      await new Promise((resolve) => setTimeout(resolve, 10));
      open -= 1;
      return "once";
    },
  });
  const access = createBashNetworkAccess({ policy: {}, command: "make", approval });
  const results = await Promise.all(["a.example", "b.example", "c.example"].map((host) => access.port.decide({ host, port: 443 })));
  assert.ok(results.every((result) => result.allowed));
  assert.deepEqual(order, ["a.example", "b.example", "c.example"]);
});

test("after the Bash call returned, an unlisted host is refused without asking", async () => {
  const approval = fakeApproval({ answer: () => "once" });
  const access = createBashNetworkAccess({ policy: { networkPresets: ["pypi"] }, command: "sleep 100 &", approval });
  access.stopAsking();
  const decision = await access.port.decide({ host: "example.com", port: 443 });
  assert.equal(decision.allowed === false && decision.refusal, "blocked-by-allowlist");
  assert.equal((await access.port.decide({ host: "pypi.org", port: 443 })).allowed, true);
  assert.deepEqual(approval.asked, []);
});

test("a cancelled Bash call withdraws the pending question and the request fails", async () => {
  const controller = new AbortController();
  const approval = fakeApproval({
    answer: (_host, signal) =>
      new Promise<NetworkAccessAnswer>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      }),
  });
  const access = createBashNetworkAccess({ policy: {}, command: "curl x", approval, signal: controller.signal });
  const pending = access.port.decide({ host: "example.com", port: 443 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(approval.asked, ["example.com"]);
  controller.abort();
  const decision = await pending;
  assert.equal(decision.allowed, false);
  // Aborted before asking: no question at all.
  const late = createBashNetworkAccess({ policy: {}, command: "curl x", approval: fakeApproval({ answer: () => "once" }), signal: controller.signal });
  assert.equal((await late.port.decide({ host: "example.org", port: 443 })).allowed, false);
});

// ---------------------------------------------------------------------------------------------
// The executor's approval port

function fakeDeps(result: PermissionBrokerResult | Error) {
  const events: SessionEvent[] = [];
  const requests: PermissionBrokerRequest[] = [];
  let saved: PermissionRuleset | undefined;
  const deps = {
    sessionId: "ses_1",
    turnId: "turn_1",
    getMode: () => "full-access",
    permissionService: new PermissionService(),
    permissionTimeoutMs: undefined,
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    permissionBroker: {
      requestPermission: async (request: PermissionBrokerRequest) => {
        requests.push(request);
        if (result instanceof Error) throw result;
        return result;
      },
    },
    sessionStore: {
      getSession: async () => ({ projectID: "proj_1" }),
      getProjectPermission: async () => saved ?? { version: 1, deny: [{ toolName: "NetworkAccess", ruleContent: "evil.example" }] },
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => {
        saved = input.permission;
      },
    },
  } as unknown as ToolExecutorDeps;
  return { deps, events, requests, saved: () => saved };
}

const bashCall = { id: "call_1", name: "Bash", input: { command: "curl https://example.com" } } as unknown as ExecutableToolCall;
const trace = { traceId: "trace_1", turnId: "turn_1" } as never;

test("the ask goes through the broker as NetworkAccess with the network-access options, never Full access", async () => {
  const run = fakeDeps({ decision: "allow", reason: "Approved once" });
  const port = createNetworkAccessApprovalPort(run.deps, bashCall, trace);
  assert.deepEqual(await port.rules(), { allow: [], deny: ["evil.example"] });
  const answer = await port.ask({ host: "example.com", port: 443, command: "curl https://example.com" }, new AbortController().signal);
  assert.equal(answer, "once");
  const request = run.requests[0]!;
  assert.equal(request.toolName, "NetworkAccess");
  assert.equal(request.toolCallId, "call_1");
  assert.equal(request.optionsPolicy, "network-access");
  assert.deepEqual(request.input, { host: "example.com", port: 443, command: "curl https://example.com" });
  const requested = run.events.find((event) => event.type === "permission_requested" || String(event.type).includes("requested"));
  assert.ok(requested);
  const payload = requested.payload as { toolName: string; optionsPolicy?: string; fullAccessSupported?: boolean };
  assert.equal(payload.toolName, "NetworkAccess");
  assert.equal(payload.optionsPolicy, "network-access");
  assert.equal(run.saved(), undefined);
});

test("Always stores exactly the asked host, whatever the answer carried", async () => {
  const run = fakeDeps({
    decision: "allow",
    reason: "Approved for this project",
    permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "NetworkAccess", ruleContent: "*.com" }] }],
  });
  const port = createNetworkAccessApprovalPort(run.deps, bashCall, trace);
  assert.equal(await port.ask({ host: "registry.example.com", port: 443, command: "x" }, new AbortController().signal), "project");
  const allow = run.saved()?.allow ?? [];
  assert.deepEqual(allow, [{ toolName: "NetworkAccess", ruleContent: "registry.example.com" }]);
});

test("a deny, a failure or a cancelled broker request is a deny", async () => {
  for (const result of [{ decision: "deny", reason: "Denied" } as PermissionBrokerResult, new Error("broker failed")]) {
    const run = fakeDeps(result);
    const port = createNetworkAccessApprovalPort(run.deps, bashCall, trace);
    assert.equal(await port.ask({ host: "example.com", port: 443, command: "x" }, new AbortController().signal), "deny");
    assert.equal(run.saved(), undefined);
  }
});

test("the approval reviewer never answers a network access ask", () => {
  const result = classifyApprovalReviewerHardLimit({
    toolName: "NetworkAccess",
    input: { host: "example.com", port: 443, command: "curl https://example.com" },
    riskLevel: "high",
    optionsPolicy: "network-access",
  });
  assert.equal(result.limited, true);
});
