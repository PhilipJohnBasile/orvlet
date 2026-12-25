import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { automationGitHubWebhookCredentialKey, type AutomationWebhookSecretRequest, type AutomationWebhookSecretResult, type OrvletAutomation } from "../packages/shared/src/index.ts";
import { createAutomationWebhookSecretBridge } from "../packages/desktop/src/scheduler/automationWebhookSecretBridge.js";
import { createAutomationWebhookSecretRelay } from "../packages/desktop/src/main/automationWebhookSecretRelay.js";
import { resolveAutomationWebhookSecret } from "../packages/desktop/src/host/automationWebhookSecretHost.js";

const SECRET = "synthetic-owner-secret-with-thirty-two-characters";
function automation(): OrvletAutomation {
  return { automationId: "automation-1", title: "Review", cronExpr: "", prompt: "Review", workspacePath: "/work/project", workspaceIdentity: "  local:project  ", workspaceKey: "local:project", locationKind: "local", recurring: true,
    eventTrigger: { kind: "github-pull-request-webhook", repository: "acme/widgets", secretId: randomUUID(), includeUpdates: false, includeDrafts: false },
    enabled: true, lifecycleStatus: "active", dispatchStatus: "idle", dispatchAttempts: 0, runCount: 0, createdAt: 1, updatedAt: 1 };
}
function requestFor(target: OrvletAutomation): AutomationWebhookSecretRequest {
  assert.equal(target.eventTrigger?.kind, "github-pull-request-webhook");
  return { type: "automation-webhook-secret-request", requestId: randomUUID(), automationId: target.automationId,
    secretId: (target.eventTrigger as Extract<NonNullable<OrvletAutomation["eventTrigger"]>, { kind: "github-pull-request-webhook" }>).secretId };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }

test("Host reads only the current enabled local automation's exact secret and rechecks after keychain access", async () => {
  let target = automation(); const request = requestFor(target); let reads = 0;
  const loading = deferred<string | null>();
  const result = resolveAutomationWebhookSecret(request, { readAutomation: async () => target,
    loadCredential: async (key) => { reads += 1; assert.equal(key, automationGitHubWebhookCredentialKey(request.secretId)); return loading.promise; }, isAvailable: () => true });
  await Promise.resolve(); target = { ...target, workspaceIdentity: "local:other", workspaceKey: "local:other" }; loading.resolve(SECRET);
  assert.equal((await result).secret, null); assert.equal(reads, 1);
  target = automation(); const currentRequest = requestFor(target);
  assert.equal((await resolveAutomationWebhookSecret(currentRequest, { readAutomation: async () => target, loadCredential: async () => SECRET, isAvailable: () => true })).secret, SECRET);
});

test("disabled, remote, wrong-ref and retired Host requests never become credential authority", async () => {
  const original = automation(); const request = requestFor(original);
  for (const target of [{ ...original, enabled: false }, { ...original, locationKind: "remote" as const }, { ...original, workspaceIdentity: "remote:ssh:box:22:me:/srv/app" },
    { ...original, eventTrigger: { ...original.eventTrigger as Extract<NonNullable<OrvletAutomation["eventTrigger"]>, { kind: "github-pull-request-webhook" }>, secretId: randomUUID() } }]) {
    let loaded = false;
    const result = await resolveAutomationWebhookSecret(request, { readAutomation: async () => target, loadCredential: async () => { loaded = true; return SECRET; }, isAvailable: () => true });
    assert.equal(result.secret, null); assert.equal(loaded, false);
  }
  let available = true; const loading = deferred<string | null>();
  const result = resolveAutomationWebhookSecret(request, { readAutomation: async () => original, loadCredential: () => loading.promise, isAvailable: () => available });
  await Promise.resolve(); available = false; loading.resolve(SECRET); assert.equal((await result).secret, null);
});

test("Main relay admits only the selected Host's validated outstanding reply; invalid and late replies are inert", () => {
  const host = {}; const foreign = {}; const replies: AutomationWebhookSecretResult[] = []; const sent: AutomationWebhookSecretRequest[] = [];
  const relay = createAutomationWebhookSecretRelay({ resolveHost: () => host, forward: (_host, request) => sent.push(request), reply: (result) => replies.push(result) });
  const request = requestFor(automation()); relay.request({ ...request, credentialKey: "provider:forbidden" }); assert.equal(sent.length, 0);
  relay.request(request); assert.equal(sent.length, 1);
  const result: AutomationWebhookSecretResult = { type: "automation-webhook-secret-result", requestId: request.requestId, secret: SECRET };
  relay.handle(foreign, result); relay.handle(host, { ...result, secret: "short" }); assert.equal(replies.length, 0);
  relay.handle(host, result); assert.equal(replies.length, 1); relay.handle(host, result); assert.equal(replies.length, 1);
  const second = requestFor(automation()); relay.request(second); relay.dispose(); assert.equal(replies.at(-1)?.secret, null);
  relay.handle(host, { ...result, requestId: second.requestId }); assert.equal(replies.at(-1)?.secret, null);
});

test("scheduler correlation times out, rejects malformed/late results and settles on disposal without secrets", async () => {
  const requests: AutomationWebhookSecretRequest[] = [];
  const bridge = createAutomationWebhookSecretBridge({ post: (message) => requests.push(message), timeoutMs: 15 });
  const target = automation(); const request = requestFor(target);
  const read = bridge.read(request.automationId, request.secretId);
  bridge.handle({ type: "automation-webhook-secret-result", requestId: requests[0]!.requestId, secret: "short" });
  // Keep the test owner alive while the production timeout itself remains unref'ed.
  await new Promise((resolve) => setTimeout(resolve, 25)); assert.equal(await read, null);
  bridge.handle({ type: "automation-webhook-secret-result", requestId: requests[0]!.requestId, secret: SECRET });
  const next = bridge.read(request.automationId, request.secretId); bridge.dispose(); assert.equal(await next, null);
  assert.equal(await bridge.read(request.automationId, request.secretId), null);
});

test("the actual scheduler/Main/Host credential path resolves without Main retaining a value", async () => {
  const target = automation(); const request = requestFor(target); const host = {};
  let replies = 0;
  let relay!: ReturnType<typeof createAutomationWebhookSecretRelay<object>>;
  const bridge = createAutomationWebhookSecretBridge({ post: (message) => relay.request(message) });
  relay = createAutomationWebhookSecretRelay({ resolveHost: () => host, reply: (result) => { replies += 1; bridge.handle(result); },
    forward: (_host, message) => { void resolveAutomationWebhookSecret(message, { readAutomation: async () => target, loadCredential: async () => SECRET, isAvailable: () => true }).then((result) => relay.handle(host, result)); } });
  assert.equal(await bridge.read(request.automationId, request.secretId), SECRET); assert.equal(replies, 1);
  bridge.dispose(); relay.dispose();
});
