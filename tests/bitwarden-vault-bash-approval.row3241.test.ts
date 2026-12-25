// Run with: pnpm exec tsx --test tests/bitwarden-vault-bash-approval.row3241.test.ts
// Row 3241, P1-A: a mid-call Bash approval asks are user-visible and published on the session
// event stream. They must show the approved placeholder, the digest must bind the projected
// action, and the real execution command must still carry the resolved value. The real executor,
// real Bash handler and real network/sandbox approval ports run here; only the execution port and
// the permission broker are fixtures.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExecutionRequest,
  ExecutionResult,
  ExecutionRunOptions,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionEvent,
  SessionId,
} from "@orvlet/contracts";
import { SessionEventType } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.ts";
import { approvalActionDigest, APPROVAL_DIGEST_MISMATCH_RULE_ID } from "../apps/orvlet-cli/packages/core/src/tool/executor/approval-digest.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { bashToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/bash.ts";
import { setPastedSecretResolver } from "../packages/shared/src/pasted-secrets.ts";

const ID = "0123456789abcdef";
const PLACEHOLDER = `{{secret:${ID}}}`;
const VALUE = "fixture-3241-bash-approval-value";
const HOST = "blocked.example";
const NETWORK_TOOL = "NetworkAccess";
const SANDBOX_TOOL = "SandboxRetry";

interface Harness {
  run: (command: string) => Promise<Awaited<ReturnType<ToolExecutorImpl["execute"]>>>;
  requests: PermissionBrokerRequest[];
  events: SessionEvent[];
  executions: Array<{ request: ExecutionRequest; options?: ExecutionRunOptions }>;
  permissionService: PermissionService;
  savedRules: () => PermissionRuleset | undefined;
  setDecision: (next: (request: PermissionBrokerRequest) => PermissionBrokerResult) => void;
  root: string;
}

async function harness(
  t: test.TestContext,
  options: {
    state: CommandSandboxState;
    decide: (request: PermissionBrokerRequest) => PermissionBrokerResult;
    onExecution?: (
      request: ExecutionRequest,
      runOptions: ExecutionRunOptions | undefined,
      count: number,
    ) => Promise<ExecutionResult | undefined>;
  },
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-bw-bash-approval-3241-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  setPastedSecretResolver(async (id) => (id === ID ? VALUE : undefined));
  t.after(() => setPastedSecretResolver(undefined));

  const requests: PermissionBrokerRequest[] = [];
  const events: SessionEvent[] = [];
  const executions: Harness["executions"] = [];
  let decide = options.decide;
  let saved: PermissionRuleset | undefined;
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const permissionService = new PermissionService();

  const executionPort = {
    resolveCommandSandbox: async () => options.state,
    run: async (request: ExecutionRequest, runOptions?: ExecutionRunOptions): Promise<ExecutionResult> => {
      const startedAt = new Date();
      // The permission flow probes the workspace root through this port; only the Bash handler's
      // own execution is part of this test's subject.
      if ((request.trace?.attributes as { toolName?: string } | undefined)?.toolName !== "Bash") {
        return {
          status: "completed",
          exitCode: 0,
          stdout: { text: `${root}\n`, bytes: 1, truncated: false },
          stderr: { text: "", bytes: 0, truncated: false },
          durationMs: 1,
          timedOut: false,
          cancelled: false,
          startedAt,
          completedAt: startedAt,
        };
      }
      executions.push({ request, ...(runOptions ? { options: runOptions } : {}) });
      const overridden = await options.onExecution?.(request, runOptions, executions.length);
      if (overridden) return overridden;
      return {
        status: "completed",
        exitCode: 0,
        stdout: { text: `ran ${request.command.mode === "shell" ? request.command.command : ""}`, bytes: 1, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt,
        completedAt: startedAt,
      };
    },
  };

  const executor = new ToolExecutorImpl({
    registry,
    executionPort: executionPort as never,
    permissionService,
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return decide(request);
      },
    },
    hookRunner: { run: async () => ({ additionalContexts: [] }) } as never,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
    emitEvent: async (event) => {
      events.push(event);
    },
    sessionId: "session-3241-bash-approval" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => saved ?? null,
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => {
        saved = input.permission;
      },
    } as never,
    workingDirectory: root,
    workspaceRoot: root,
    mode: "build",
  });

  return {
    root,
    requests,
    events,
    executions,
    permissionService,
    savedRules: () => saved,
    setDecision: (next) => {
      decide = next;
    },
    run: (command) =>
      executor.execute({
        id: `call_3241_bash_${crypto.randomUUID()}`,
        name: "Bash",
        input: { command },
      }),
  };
}

function allowOnce(): PermissionBrokerResult {
  return { decision: "allow", reason: "Approved once" };
}

function sandboxState(overrides: Partial<CommandSandboxState["policy"]> = {}): CommandSandboxState {
  return {
    policy: {
      mode: "workspace-write",
      network: "allowlist",
      allowedDomains: [],
      retryOnDenial: false,
      autoApprove: false,
      ...overrides,
    },
    source: "user",
    enforcement: "honored",
    enforced: true,
    privateStateGuard: true,
  } as CommandSandboxState;
}

function requestsOf(requests: PermissionBrokerRequest[], policy: string): PermissionBrokerRequest[] {
  return requests.filter((request) => request.optionsPolicy === policy);
}

function permissionRequested(events: SessionEvent[], toolName: string): Array<{ payload: Record<string, unknown> }> {
  return events.filter(
    (event) =>
      event.type === SessionEventType.PermissionRequested &&
      (event.payload as { toolName?: string }).toolName === toolName,
  ) as never;
}

test("a network ask shows the placeholder in the broker, event and digest while the command runs with the value", async (t) => {
  const fixture = await harness(t, {
    state: sandboxState(),
    decide: () => allowOnce(),
    onExecution: async (_request, runOptions) => {
      assert.ok(runOptions?.networkAccess, "the Bash handler passes the network decision port");
      const decision = await runOptions.networkAccess!.decide({ host: HOST, port: 443, protocol: "https" });
      assert.equal(decision.allowed, true);
      return undefined;
    },
  });

  const result = await fixture.run(`curl https://${HOST} -H "Authorization: Bearer ${PLACEHOLDER}"`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(fixture.executions.length, 1, "exactly one real execution");
  const executed = fixture.executions[0]!.request.command;
  assert.equal(executed.mode, "shell");
  assert.ok(executed.mode === "shell" && executed.command.includes(VALUE), "the child still receives the value");

  const network = requestsOf(fixture.requests, "network-access");
  assert.equal(network.length, 1, "the mid-call ask reached the broker");
  const displayInput = network[0]!.input as Record<string, unknown>;
  assert.equal(displayInput.host, HOST);
  assert.equal(displayInput.port, 443);
  assert.equal(displayInput.protocol, "https");
  assert.match(String(displayInput.command), new RegExp(PLACEHOLDER.replace(/[{}]/gu, "\\$&"), "u"));
  assert.equal(JSON.stringify(network[0]).includes(VALUE), false, "the broker request never carries the value");
  assert.equal(network[0]!.toolName, NETWORK_TOOL);
  assert.equal(network[0]!.ruleId, "sandbox.networkAllowlist");
  assert.equal(network[0]!.optionsPolicy, "network-access");

  const requested = permissionRequested(fixture.events, NETWORK_TOOL);
  assert.equal(requested.length, 1);
  for (const event of [network[0]!.input]) {
    const digest = approvalActionDigest({
      requestId: network[0]!.requestId,
      toolName: NETWORK_TOOL,
      input: event,
    });
    const permissionEvent = fixture.events.find(
      (item) =>
        (item.payload as { requestId?: string }).requestId === network[0]!.requestId,
    ) as { payload: { input: unknown; actionDigest: string } } | undefined;
    assert.ok(permissionEvent, "the PermissionRequested event was published");
    assert.deepEqual(permissionEvent.payload.input, event);
    assert.equal(permissionEvent.payload.actionDigest, digest, "the digest binds the projected action");
  }
  assert.equal(JSON.stringify(fixture.events).includes(VALUE), false, "no event carries the value");
});

test("session and project allow answers still grant the exact host, not the placeholder", async (t) => {
  const session = await harness(t, {
    state: sandboxState(),
    decide: (request) =>
      request.optionsPolicy === "network-access"
        ? {
            decision: "allow",
            reason: "Approved for this session",
            // The answer's own rule is ignored; only the port's exact host is granted.
            sessionPermissionUpdates: [
              { type: "addRules", behavior: "allow", rules: [{ toolName: NETWORK_TOOL, ruleContent: "*.example" }] },
            ],
          }
        : allowOnce(),
    onExecution: async (_request, runOptions) => {
      const decision = await runOptions!.networkAccess!.decide({ host: HOST, port: 443, protocol: "https" });
      assert.equal(decision.allowed, true);
      return undefined;
    },
  });
  await session.run(`curl https://${HOST}/x ${PLACEHOLDER}`);
  assert.deepEqual(
    session.permissionService.sessionAllowRules(NETWORK_TOOL).map((rule) => rule.ruleContent),
    [HOST],
    "the exact asked host is what the session remembers",
  );

  const project = await harness(t, {
    state: sandboxState(),
    decide: (request) =>
      request.optionsPolicy === "network-access"
        ? {
            decision: "allow",
            reason: "Approved for this project",
            permissionUpdates: [
              { type: "addRules", behavior: "allow", rules: [{ toolName: NETWORK_TOOL, ruleContent: "*.example" }] },
            ],
          }
        : allowOnce(),
    onExecution: async (_request, runOptions) => {
      await runOptions!.networkAccess!.decide({ host: HOST, port: 443, protocol: "https" });
      return undefined;
    },
  });
  await project.run(`curl https://${HOST}/x ${PLACEHOLDER}`);
  assert.deepEqual(project.savedRules()?.allow, [{ toolName: NETWORK_TOOL, ruleContent: HOST }], "only the exact host is persisted");
  assert.equal(JSON.stringify(project.savedRules()).includes(VALUE), false);
});

test("a denied network ask refuses the connection, publishes no value and runs once", async (t) => {
  const fixture = await harness(t, {
    state: sandboxState(),
    decide: (request) =>
      request.optionsPolicy === "network-access"
        ? { decision: "deny", reason: `Denied by the user for ${VALUE}` }
        : allowOnce(),
    onExecution: async (_request, runOptions) => {
      const decision = await runOptions!.networkAccess!.decide({ host: HOST, port: 443, protocol: "https" });
      assert.equal(decision.allowed, false);
      return {
        status: "failed",
        exitCode: 7,
        stdout: { text: "could not connect", bytes: 16, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt: new Date(),
        completedAt: new Date(),
      };
    },
  });
  const result = await fixture.run(`curl https://${HOST} ${PLACEHOLDER}`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(fixture.executions.length, 1);
  assert.equal(JSON.stringify(fixture.events).includes(VALUE), false);
  for (const event of fixture.events) {
    assert.equal(JSON.stringify(event).includes(VALUE), false, "the broker-supplied denial reason is projected");
  }
  const resolved = fixture.events.find(
    (event) =>
      event.type === SessionEventType.PermissionResolved &&
      (event.payload as { requestId?: string }).requestId !== undefined,
  ) as { payload: { reason?: string } } | undefined;
  assert.ok(resolved);
  assert.equal(String(resolved.payload.reason).includes(VALUE), false);
});

test("a retry-outside-sandbox ask shows the placeholder in both sinks and still executes the value", async (t) => {
  const fixture = await harness(t, {
    state: sandboxState({ network: "off", retryOnDenial: true }),
    decide: () => allowOnce(),
    onExecution: async (_request, _runOptions, count) => {
      if (count > 1) return undefined; // the allowed retry runs for real
      const startedAt = new Date();
      return {
        status: "failed",
        exitCode: 1,
        stdout: { text: "Operation not permitted", bytes: 23, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt,
        completedAt: startedAt,
      };
    },
  });

  const result = await fixture.run(`printf %s ${PLACEHOLDER}`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(fixture.executions.length, 2, "the user approved one retry");
  const first = fixture.executions[0]!.request.command;
  const retry = fixture.executions[1]!.request.command;
  assert.ok(first.mode === "shell" && first.command.includes(VALUE));
  assert.ok(retry.mode === "shell" && retry.command.includes(VALUE), "the retry still receives the value");

  const escalation = requestsOf(fixture.requests, "sandbox-escalation");
  assert.equal(escalation.length, 1);
  const displayInput = escalation[0]!.input as { command: string; blocked: string; mode: string };
  assert.match(displayInput.command, /\{\{secret:[a-f0-9]{16}\}\}/u);
  assert.equal(displayInput.command.includes(VALUE), false);
  assert.equal(escalation[0]!.toolName, SANDBOX_TOOL);
  assert.equal(JSON.stringify(escalation[0]).includes(VALUE), false);
  assert.equal(JSON.stringify(fixture.events).includes(VALUE), false);

  const permissionEvent = fixture.events.find(
    (item) => (item.payload as { requestId?: string }).requestId === escalation[0]!.requestId,
  ) as { payload: { input: unknown; actionDigest: string; reason: string } } | undefined;
  assert.ok(permissionEvent);
  assert.deepEqual(permissionEvent.payload.input, displayInput);
  assert.equal(
    permissionEvent.payload.actionDigest,
    approvalActionDigest({ requestId: escalation[0]!.requestId, toolName: SANDBOX_TOOL, input: displayInput }),
  );
  assert.equal(permissionEvent.payload.reason.includes(VALUE), false);
});

test("a denied sandbox retry executes no second run and publishes no value", async (t) => {
  const fixture = await harness(t, {
    state: sandboxState({ network: "off", retryOnDenial: true }),
    decide: (request) =>
      request.optionsPolicy === "sandbox-escalation"
        ? { decision: "deny", reason: `Denied for ${VALUE}` }
        : allowOnce(),
    onExecution: async () => {
      const startedAt = new Date();
      return {
        status: "failed",
        exitCode: 1,
        stdout: { text: "Operation not permitted", bytes: 23, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt,
        completedAt: startedAt,
      };
    },
  });
  const result = await fixture.run(`printf %s ${PLACEHOLDER}`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(fixture.executions.length, 1, "deny runs nothing else");
  assert.equal(JSON.stringify(result.output).includes(VALUE), false);
  assert.equal(JSON.stringify(fixture.events).includes(VALUE), false);

  // The digest mismatch rule is unchanged and is not repurposed by projection.
  assert.equal(APPROVAL_DIGEST_MISMATCH_RULE_ID, "approval.digest_mismatch");
});
