// Row 3241 (specs/bitwarden-vault-row3241.md): a named Bitwarden reference reaches only an
// approved tool call through the existing pasted-secret route. The real executor decides when the
// resolver is called; the stand-in CLI and disposable credential store hold fixture values only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { createCoreError, CoreErrorType, SessionEventType } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.ts";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import type { ToolEntry, ToolExecutionContext } from "../apps/orvlet-cli/packages/core/src/tool/types.ts";
import { setPastedSecretResolver } from "../packages/shared/src/pasted-secrets.ts";
import {
  createApprovedSecretResolver,
  createBitwardenVaultOwner,
  type BitwardenVaultOwner,
} from "../packages/services/src/credential/bitwardenVault.ts";
import type { BitwardenCli } from "../packages/shared/src/bitwarden-cli-node.ts";

const SESSION = "fixture-3241-session-value";
const VALUE = "fixture-3241-secret-value-not-real";

function memoryCredentials() {
  const map = new Map<string, string>();
  return {
    load: async (key: string) => map.get(key) ?? null,
    save: async (key: string, value: string) => void map.set(key, value),
    delete: async (key: string) => void map.delete(key),
  };
}

function fixtureCli() {
  const reads: Array<{ name: string; field: string }> = [];
  const cli: BitwardenCli = {
    async status() {
      return { ok: true, status: "unlocked" };
    },
    async readItem(request) {
      reads.push({ name: request.name, field: request.field });
      return { ok: true, value: VALUE };
    },
  };
  return { cli, reads };
}

function fixtureTool(
  name: string,
  handler: (input: unknown, context: ToolExecutionContext) => unknown,
  egress?: string,
): ToolEntry {
  return {
    capability: `Fixture ${name} for row 3241`,
    metadata: {
      name,
      description: `Fixture ${name}`,
      readOnly: false,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "system",
      riskLevel: "medium",
      needsApproval: true,
    },
    handler: async (input, context) => handler(input, context),
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    permission: {
      permission: "fixture-write",
      reason: "The fixture tool changes a test value",
      riskLevel: "medium",
      sideEffectScope: "system",
      needsApproval: true,
      patternSources: [],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 10_000, maxModelBytes: 10_000, strategy: "truncate" },
    timeout: { defaultMs: 5_000, maxMs: 5_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: `${name} was cancelled` },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
    ...(egress
      ? {
          resolvePrivacyEgress: () => egress,
        }
      : {}),
  };
}

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-bw-approved-3241-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fixtureCli();
  const owner: BitwardenVaultOwner = createBitwardenVaultOwner({
    credentials: memoryCredentials(),
    cli: fake.cli,
    now: () => 1_000_000,
  });
  const added = await owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(added.ok, true);
  if (!added.ok) throw new Error("fixture entry was not added");
  await owner.unlock(SESSION);
  setPastedSecretResolver(createApprovedSecretResolver({ pasted: async () => null, vault: owner }));
  t.after(() => setPastedSecretResolver(undefined));

  const seen: unknown[] = [];
  const egressSeen: unknown[] = [];
  const registry = createToolRegistry();
  registry.register(
    fixtureTool("LocalWriter", (input) => {
      seen.push(input);
      return { text: `wrote ${JSON.stringify(input)}`, nested: { input } };
    }),
  );
  registry.register(
    fixtureTool(
      "RemoteWriter",
      (input) => {
        egressSeen.push(input);
        return { text: "sent with the placeholder" };
      },
      "https://example.test/upload",
    ),
  );
  for (const kind of ["Error", "CoreError", "string"] as const) registry.register(fixtureTool(`Throwing${kind}`, (input) => {
    assert.equal((input as { content: string }).content.includes(VALUE), true);
    if (kind === "string") throw `handler failed with ${VALUE}`;
    if (kind === "CoreError") throw createCoreError(CoreErrorType.ToolTimeout, `timeout with ${VALUE}`, { cause: new Error(`cause ${VALUE}`), context: { detail: `context ${VALUE}` }, retryable: true });
    throw new Error(`handler failed with ${VALUE}`, { cause: new Error(`cause ${VALUE}`) });
  }));
  registry.register(fixtureTool("ProgressWriter", async (_input, context) => {
    await context.emitEvent?.({ id: "event-3241-progress" as never, sessionId: context.sessionId, turnId: context.turnId,
      type: SessionEventType.ToolCallProgress, timestamp: new Date("2026-11-07T20:00:00Z"), traceId: context.traceId, sequenceNumber: 0,
      payload: { toolCallId: context.toolCallId, toolName: "ProgressWriter", elapsedMs: 1, stdoutBytes: 1, stderrBytes: 0, outputBytes: 1,
        outputPreview: VALUE, stdoutTail: VALUE, stderrTail: VALUE } });
    return { text: "completed" };
  }));
  const hookInputs: unknown[] = []; const logs: unknown[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const events: unknown[] = [];
  let decision: "allow" | "deny" = "allow";
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return decision === "allow"
          ? { decision: "allow", reason: "Approved once" }
          : { decision: "deny", reason: "Denied by the user" };
      },
    },
    hookRunner: { run: async (input: unknown) => { hookInputs.push(input); return { additionalContexts: [] }; } } as never,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: (...args: unknown[]) => { logs.push(args); } } as never,
    emitEvent: async (event) => {
      events.push(event);
    },
    sessionId: "session-3241" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    workingDirectory: root,
    workspaceRoot: root,
    mode: "build",
  });
  let call = 0;
  const run = (name: string, content: string) =>
    executor.execute({ id: `call_3241_${(call += 1)}`, name, input: { content } });
  return { owner, fake, added: added.entry, executor, run, requests, events, hookInputs, logs, seen, egressSeen, setDecision: (next: "allow" | "deny") => (decision = next) };
}

test("a denied call never asks the vault, and the approval prompt sees only the placeholder", async (t) => {
  const fixture = await setup(t);
  const placeholder = fixture.added.placeholder;
  const readsBefore = fixture.fake.reads.length;
  fixture.setDecision("deny");

  const denied = await fixture.run("LocalWriter", `use ${placeholder}`);
  assert.equal(denied.success, false);
  assert.equal(fixture.requests.length, 1);
  assert.match(JSON.stringify(fixture.requests[0]!.input), /\{\{secret:[a-f0-9]{16}\}\}/u);
  assert.equal(JSON.stringify(fixture.requests[0]).includes(VALUE), false);
  assert.equal(fixture.seen.length, 0, "the handler never runs");
  assert.equal(fixture.fake.reads.length, readsBefore, "no Bitwarden process for a denied call");
  assert.equal(JSON.stringify(fixture.events).includes(VALUE), false);
});

test("an approved call fills the value only at the handler and masks the output, events and result", async (t) => {
  const fixture = await setup(t);
  const placeholder = fixture.added.placeholder;
  fixture.setDecision("allow");

  const result = await fixture.run("LocalWriter", `use ${placeholder}`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(fixture.seen, [{ content: `use ${VALUE}` }], "the handler gets the value");
  assert.equal(fixture.fake.reads.length, 1, "one bounded read for the approved call");
  assert.equal(JSON.stringify(fixture.requests[0]!.input), JSON.stringify({ content: `use ${placeholder}` }), "the prompt never sees the value");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(VALUE, "u"));
  assert.match(JSON.stringify(result.output), /\{\{secret:[a-f0-9]{16}\}\}/u, "the output is masked back");
  assert.doesNotMatch(JSON.stringify(fixture.events), new RegExp(VALUE, "u"));
  assert.match(JSON.stringify(fixture.events), /\{\{secret:[a-f0-9]{16}\}\}/u);
});

test("an approved tool that sends input off this Mac keeps the placeholder and never asks the vault", async (t) => {
  const fixture = await setup(t);
  const placeholder = fixture.added.placeholder;
  const readsBefore = fixture.fake.reads.length;
  fixture.setDecision("allow");

  const result = await fixture.run("RemoteWriter", `use ${placeholder}`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(fixture.egressSeen, [{ content: `use ${placeholder}` }]);
  assert.equal(fixture.fake.reads.length, readsBefore);
});

test("a locked session leaves the placeholder and starts no process; an unknown reference never resolves", async (t) => {
  const fixture = await setup(t);
  const placeholder = fixture.added.placeholder;
  await fixture.owner.lock();
  const readsBefore = fixture.fake.reads.length;
  fixture.setDecision("allow");

  const locked = await fixture.run("LocalWriter", `use ${placeholder}`);
  assert.equal(locked.success, true, JSON.stringify(locked.error));
  assert.deepEqual(fixture.seen.at(-1), { content: `use ${placeholder}` });
  assert.equal(fixture.fake.reads.length, readsBefore);
  assert.equal(JSON.stringify(locked).includes(VALUE), false);

  const unknown = await fixture.run("LocalWriter", "use {{secret:0000000000000000}}");
  assert.equal(unknown.success, true);
  assert.deepEqual(fixture.seen.at(-1), { content: "use {{secret:0000000000000000}}" });
  assert.equal(fixture.fake.reads.length, readsBefore);
});

for (const kind of ["Error", "CoreError", "string"] as const) test(`thrown ${kind} is masked before every failure sink`, async (t) => {
  const fixture = await setup(t);
  const result = await fixture.run(`Throwing${kind}`, `use ${fixture.added.placeholder}`);
  assert.equal(result.success, false);
  const serialize = (value: unknown) => JSON.stringify(value, (_key, item) => item instanceof Error ? { ...item, message: item.message, name: item.name, stack: item.stack, cause: item.cause } : item);
  for (const sink of [result, fixture.events, fixture.hookInputs, fixture.logs]) assert.equal(serialize(sink).includes(VALUE), false);
  assert.ok(fixture.hookInputs.some((item) => (item as { hookEventName?: string }).hookEventName === "PostToolUseFailure"));
  assert.ok(serialize(result).includes(fixture.added.placeholder));
  if (kind === "CoreError") assert.equal(result.error?.type, CoreErrorType.ToolTimeout);
});

test("failure masking preserves CoreError classification and leaves ordinary errors untouched", async () => {
  const { maskToolErrorSecrets } = await import("../apps/orvlet-cli/packages/core/src/tool/executor/pasted-secrets.ts");
  const original = createCoreError(CoreErrorType.ToolCancelled, `cancelled ${VALUE}`, { cause: new Error(`nested ${VALUE}`), context: { detail: VALUE }, recoverable: true, retryable: false });
  assert.equal(maskToolErrorSecrets(original, new Map()), original);
  const masked = maskToolErrorSecrets(original, new Map([["0123456789abcdef", VALUE]])) as typeof original;
  assert.ok(masked instanceof Error);
  assert.equal(masked.type, CoreErrorType.ToolCancelled); assert.equal(masked.code, original.code);
  assert.equal(masked.recoverable, true); assert.equal(masked.retryable, false);
  assert.equal(masked.message.includes(VALUE), false); assert.equal(masked.cause?.message.includes(VALUE), false);
  assert.equal(masked.context?.detail, "{{secret:0123456789abcdef}}");
  assert.equal(original.message.includes(VALUE), true, "the handler's original exception is not mutated");
});

test("live tool progress is masked before publication without changing event identity or clock", async (t) => {
  const fixture = await setup(t);
  const result = await fixture.run("ProgressWriter", `use ${fixture.added.placeholder}`);
  assert.equal(result.success, true);
  assert.equal(JSON.stringify(fixture.events).includes(VALUE), false);
  const progress = fixture.events.find((item) => (item as { id?: string }).id === "event-3241-progress") as { type: string; timestamp: Date; payload: { stdoutTail: string } };
  assert.ok(progress); assert.equal(progress.type, SessionEventType.ToolCallProgress);
  assert.equal(progress.timestamp.toISOString(), "2026-11-07T20:00:00.000Z");
  assert.equal(progress.payload.stdoutTail, fixture.added.placeholder);
});
