// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/endpoint-pool-request-auth.row1226.test.ts
// specs/ollama-endpoint-pools.md "Pool routing": a keyless local provider with an endpoint pool asks
// the Host for every model request (the Host owns the in-flight counts and picks the endpoint); a
// keyless provider without a pool never asks. Real agent over stdio, scripted model on 127.0.0.1.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, startFakeModel } from "./acp-harness.ts";

type Message = Record<string, unknown> & { id?: number | string; method?: string; params?: Record<string, unknown> };

function host() {
  const input = new PassThrough();
  const output = new PassThrough();
  const headerRequests: Array<Record<string, unknown>> = [];
  const waiting = new Map<number | string, (message: Message) => void>();
  let buffer = "";
  let nextId = 1;
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Message;
      if (typeof message.method === "string" && message.id !== undefined) {
        let result: unknown = {};
        if (message.method === "session/requestRuntimePreferences") result = { nativeSearchEnhancementsEnabled: false };
        if (message.method === "interaction/requestPermission") result = { decision: "allow" };
        if (message.method === "interaction/requestProviderRuntimeHeaders") {
          headerRequests.push(message.params ?? {});
          // The Host picked the primary itself: nothing but the lease.
          result = { headersApplied: true, requestAuth: {}, endpointLease: { leaseId: `lease-${headerRequests.length}`, endpointId: "pool-a", poolSize: 2 } };
        }
        input.write(`${JSON.stringify({ id: message.id, result })}\n`);
        continue;
      }
      if (message.id !== undefined && message.id !== null && typeof message.method !== "string") {
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      }
    }
  });
  const call = (method: string, params?: unknown) => {
    const id = nextId++;
    const response = new Promise<Message>((done) => waiting.set(id, done));
    input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  };
  const clientId = randomUUID();
  const command = async (type: string, sessionId: string | null, payload: Record<string, unknown>) => {
    const response = await call("v4/command", { commandId: randomUUID(), clientId, sessionId, type, payload, issuedAt: Date.now() });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  };
  return { input, output, headerRequests, command };
}

async function run(withPool: boolean) {
  const model = await startFakeModel([{ text: ["Pooled reply."] }]);
  const home = await createAcpHome(model.port, undefined, { providerId: "pool-a" });
  try {
    const file = join(home.home, ".orvlet", "v2", "provider_config.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    const rules = config.config.providerConfigRules.providerRules;
    if (withPool) {
      rules[0].config.access = { type: "api-key", endpointPool: { providerIds: ["member"] } };
      rules.push({ ...rules[0], providerId: "member", providerName: "Member", config: { ...rules[0].config, access: { type: "api-key" } } });
    }
    await writeFile(file, JSON.stringify(config));
    const fake = host();
    const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: fake.input, output: fake.output, presentationSurface: "desktop", version: "test" });
    try {
      const created = await fake.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
      const sessionId = (created.result as { sessionId: string }).sessionId;
      await fake.command("sendText", sessionId, { text: "Say hello." });
      const started = Date.now();
      while (model.turnRequests.length === 0) {
        if (Date.now() - started > 60_000) throw new Error("Timed out waiting for the model request");
        await new Promise((done) => setTimeout(done, 25));
      }
      return fake.headerRequests;
    } finally {
      fake.input.end();
      await agent.catch(() => undefined);
    }
  } finally {
    await model.close();
    await home.cleanup();
  }
}

test("a keyless provider with an endpoint pool asks the Host before its model request", { timeout: 120_000 }, async () => {
  const requests = await run(true);
  assert.ok(requests.length >= 1, "the Host was asked for the request's endpoint");
  assert.equal(requests[0]!.providerId, "pool-a");
  assert.equal(requests[0]!.credentialBinding, undefined, "a keyless provider sends no credential binding");
});

test("a keyless provider without a pool never asks the Host", { timeout: 120_000 }, async () => {
  assert.deepEqual(await run(false), []);
});
