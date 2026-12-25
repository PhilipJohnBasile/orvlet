// Main owns Engine agent credentials; Host requests receive only the selected target's key.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  type HostOrvletEngineRequest,
} from "../packages/shared/src/orvlet-engine.ts";
import { hashAgentKey, createOrvletEngineAgentKeys } from "../packages/desktop/src/main/orvletEngineAgentKeys.ts";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import type { OrvletEngineApiKeys } from "../packages/desktop/src/main/orvletEngineApiKeys.ts";
import type { OrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";

test("Main routes target-scoped agent credentials explicitly and never starts or loads Engine", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-agent-requests-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const engineSyncs: unknown[] = [];
  const keys = createOrvletEngineAgentKeys({
    filePath: join(home, "engine-agent-keys.json"),
    encryption: {
      encrypt: async (plaintext) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
      decrypt: async (ciphertext) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
    },
    onChange: async (params) => engineSyncs.push(params),
  });
  const stored = await keys.ensure({ targetId: "opencode", label: "OpenCode" });
  const engineState = {
    process: "running",
    generation: 7,
    status: { state: "ready", model: { id: "smoke-model" } },
  };
  const supervisorCalls: string[] = [];
  const supervisor = {
    state: () => engineState,
    refreshStatus: async () => engineState,
    apiKeys: async (operation: string, params?: Record<string, unknown>) => {
      supervisorCalls.push(operation);
      if (operation === "agentKeysSet") engineSyncs.push(params?.agentKeys);
      return undefined;
    },
  } as unknown as OrvletEngineSupervisor;
  const apiKeys = {
    view: async () => ({
      keys: [],
      port: { fixed: true, port: 48_321 },
      gateway: { port: 48_321, fallback: false },
    }),
  } as unknown as OrvletEngineApiKeys;
  const send = async (operation: string, fields: Record<string, unknown> = {}) => {
    const request = hostOrvletEngineRequestSchema.parse({
      type: "orvlet-engine-request",
      requestId: "00000000-0000-4000-8000-000000000047",
      operation,
      ...fields,
    }) as HostOrvletEngineRequest;
    return answerOrvletEngineRequest(supervisor, request, undefined, undefined, apiKeys, keys);
  };

  const listed = await send("agentLauncherKeys");
  assert.equal(listed.agentLauncherKeys?.length, 1);
  const summary = listed.agentLauncherKeys?.[0];
  assert.deepEqual({
    id: summary?.id,
    targetId: summary?.targetId,
    label: summary?.label,
  }, {
    id: stored.id,
    targetId: "opencode",
    label: "OpenCode",
  });
  assert.equal(typeof summary?.createdAt, "number");
  assert.ok(!JSON.stringify(listed).includes(stored.key), "the list is summary-only");
  assert.ok(hostOrvletEngineResultSchema.safeParse({
    type: "orvlet-engine-result",
    requestId: "00000000-0000-4000-8000-000000000047",
    ...listed,
  }).success);

  const launch = await send("agentLauncherKeyForLaunch", {
    agentLauncherTargetId: "opencode",
    agentLauncherProtocol: "openai-chat",
    model: "smoke-model",
  });
  assert.deepEqual(launch.agentLauncherCredential, {
    baseUrl: "http://127.0.0.1:48321/v1",
    key: stored.key,
  });
  assert.ok(engineSyncs.some((sync) => JSON.stringify(sync).includes(hashAgentKey(stored.key))));
  assert.ok(!JSON.stringify(engineSyncs).includes(stored.key), "Main sends only key hashes to Engine");
  assert.ok(!supervisorCalls.some((operation) => operation === "start" || operation === "load"));

  const wrongModel = await send("agentLauncherKeyForLaunch", {
    agentLauncherTargetId: "opencode",
    agentLauncherProtocol: "openai-chat",
    model: "different-model",
  });
  assert.equal(wrongModel.ok, false, "launch requires the exact already-loaded model");

  const setup = await send("agentLauncherKeyForSetup", { agentLauncherTargetId: "opencode" });
  assert.deepEqual(setup.agentLauncherCredential, launch.agentLauncherCredential);

  const copied = await send("agentLauncherKeyCopy", { agentLauncherKeyId: stored.id });
  assert.equal(copied.copiedAgentLauncherKey, stored.key, "plaintext is returned only by explicit Copy");
  const revoked = await send("agentLauncherKeyRevoke", { agentLauncherKeyId: stored.id });
  assert.equal(revoked.ok, true);
  assert.deepEqual(await keys.list(), []);
  assert.ok(engineSyncs.some((sync) => JSON.stringify(sync) === JSON.stringify({ keys: [] })));
});

test("the first Engine launch creates its key before it requires the key gateway, which runs only while a key is set", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-agent-first-launch-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // Like the engine: the gateway is up only while at least one key hash is set.
  let keyHashes = 0;
  const keys = createOrvletEngineAgentKeys({
    filePath: join(home, "engine-agent-keys.json"),
    encryption: {
      encrypt: async (plaintext) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
      decrypt: async (ciphertext) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
    },
    onChange: async (params) => {
      keyHashes = params.keys.length;
    },
  });
  const engineState = { process: "running", generation: 3, status: { state: "ready", model: { id: "smoke-model" } } };
  const supervisor = {
    state: () => engineState,
    refreshStatus: async () => engineState,
    apiKeys: async (operation: string, params?: Record<string, unknown>) => {
      if (operation === "agentKeysSet") keyHashes = ((params ?? {}).agentKeys as { keys: unknown[] }).keys.length;
      return undefined;
    },
  } as unknown as OrvletEngineSupervisor;
  const apiKeys = {
    view: async () => ({ keys: [], port: { fixed: false, port: 0 }, gateway: keyHashes > 0 ? { port: 50_123, fallback: false } : null }),
  } as unknown as OrvletEngineApiKeys;
  const request = hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request",
    requestId: "00000000-0000-4000-8000-000000000470",
    operation: "agentLauncherKeyForLaunch",
    agentLauncherTargetId: "claude-code",
    agentLauncherProtocol: "anthropic-messages",
    model: "smoke-model",
  }) as HostOrvletEngineRequest;
  assert.deepEqual(await keys.list(), [], "no key exists before the first launch");
  const launch = await answerOrvletEngineRequest(supervisor, request, undefined, undefined, apiKeys, keys);
  assert.equal(launch.ok, true, JSON.stringify(launch));
  assert.equal(launch.agentLauncherCredential?.baseUrl, "http://127.0.0.1:50123/v1");
  assert.equal((await keys.list()).length, 1);
});
