// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/network-approval-session-row1817.test.ts
// Row 1817 (specs/command-sandbox.md, "Asking"): the network approval prompt names the host, port
// and protocol and lets the user allow once, for the session, or always (the project).
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionBrokerRequest, PermissionBrokerResult, PermissionRuleset, SessionEvent } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { createNetworkAccessApprovalPort } from "../src/tool/executor/network-access-approval.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";
import { createBashNetworkAccess } from "../src/tool/handlers/bash-network-access.ts";
import type { ExecutableToolCall } from "../src/tool/types.ts";

function fakeDeps(result: PermissionBrokerResult, service = new PermissionService()) {
  const events: SessionEvent[] = [];
  const requests: PermissionBrokerRequest[] = [];
  let saved: PermissionRuleset | undefined;
  const deps = {
    sessionId: "ses_1",
    turnId: "turn_1",
    getMode: () => "build",
    permissionService: service,
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    permissionBroker: {
      requestPermission: async (request: PermissionBrokerRequest) => {
        requests.push(request);
        return result;
      },
    },
    sessionStore: {
      getSession: async () => ({ projectID: "proj_1" }),
      getProjectPermission: async () => saved ?? null,
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => {
        saved = input.permission;
      },
    },
  } as unknown as ToolExecutorDeps;
  return { deps, events, requests, saved: () => saved, service };
}

const bashCall = { id: "call_1", name: "Bash", input: { command: "curl https://example.com:8443" } } as unknown as ExecutableToolCall;
const trace = { traceId: "trace_1", turnId: "turn_1" } as never;
const never = new AbortController().signal;

test("the prompt carries the host, port and protocol", async () => {
  const run = fakeDeps({ decision: "allow", reason: "Approved once" });
  const port = createNetworkAccessApprovalPort(run.deps, bashCall, trace);
  await port.ask({ host: "api.example.com", port: 8443, protocol: "https", command: "curl https://api.example.com:8443" }, never);
  const request = run.requests[0]!;
  assert.deepEqual(request.input, { host: "api.example.com", port: 8443, command: "curl https://api.example.com:8443", protocol: "https" });
  assert.match(request.reason, /api\.example\.com on port 8443 over https/u);
  assert.equal(request.optionsPolicy, "network-access");
});

test("allow for the session is exactly this host, in memory, and ends with the session", async () => {
  const run = fakeDeps({
    decision: "allow",
    reason: "Approved for this session",
    // Whatever the answer carried, only the asked host is granted.
    sessionPermissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "NetworkAccess", ruleContent: "*.com" }] }],
  });
  const port = createNetworkAccessApprovalPort(run.deps, bashCall, trace);
  assert.equal(await port.ask({ host: "api.example.com", port: 443, protocol: "https", command: "x" }, never), "session");
  assert.equal(run.saved(), undefined, "nothing is stored in the project");
  assert.deepEqual((await port.rules()).allow, ["api.example.com"]);
  // A later command of the same session is not asked about that host.
  const second = createNetworkAccessApprovalPort(run.deps, bashCall, trace);
  const access = createBashNetworkAccess({ policy: {}, command: "curl again", approval: second });
  const decision = await access.port.decide({ host: "api.example.com", port: 443, protocol: "https" });
  assert.equal(decision.allowed, true);
  assert.equal(run.requests.length, 1, "no second question");
  // Another host still asks.
  assert.equal(
    (await createBashNetworkAccess({ policy: {}, command: "x", approval: second }).port.decide({ host: "other.example.com", port: 443, protocol: "https" })).allowed,
    true,
  );
  assert.equal(run.requests.length, 2);
  // A new session starts empty.
  const fresh = fakeDeps({ decision: "deny", reason: "no" });
  assert.deepEqual((await createNetworkAccessApprovalPort(fresh.deps, bashCall, trace).rules()).allow, []);
});

test("allow once and always keep their meaning", async () => {
  const once = fakeDeps({ decision: "allow", reason: "Approved once" });
  assert.equal(await createNetworkAccessApprovalPort(once.deps, bashCall, trace).ask({ host: "a.example", port: 80, protocol: "http", command: "x" }, never), "once");
  assert.deepEqual(await createNetworkAccessApprovalPort(once.deps, bashCall, trace).rules(), { allow: [], deny: [] });
  const always = fakeDeps({
    decision: "allow",
    reason: "Approved for this project",
    permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "NetworkAccess", ruleContent: "a.example" }] }],
  });
  assert.equal(await createNetworkAccessApprovalPort(always.deps, bashCall, trace).ask({ host: "a.example", port: 80, command: "x" }, never), "project");
  assert.deepEqual(always.saved()?.allow, [{ toolName: "NetworkAccess", ruleContent: "a.example" }]);
});
