// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/inherited-mcp-runtime-preferences.test.ts
// specs/config-inheritance.md "MCP servers": a runtime materialized without `inheritedMcpServers`
// params (a released v4 conversation rebuilt from the store) takes the Host's runtime-preferences
// answer, so inherited servers survive the rebuild; explicit params still win.
// A fake Host drives the real Orvlet protocol agent over in-memory NDJSON. Each stub MCP server is a
// Node one-liner that only records that it was started and exits.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

type Message = Record<string, unknown> & { id?: number | string; method?: string };

let model: FakeModel;
let home: AcpHome;
let agent: Promise<void>;
const input = new PassThrough();
const output = new PassThrough();
const waiting = new Map<number | string, (message: Message) => void>();
let nextId = 1;
const clientId = randomUUID();
/** Servers the fake Host answers in `session/requestRuntimePreferences`. */
let preferenceServers: unknown[] = [];

function stubServer(name: string, marker: string) {
  return {
    name,
    command: process.execPath,
    args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`],
    env: [],
  };
}

function call(method: string, params: unknown, timeoutMs = 20_000): Promise<Message> {
  const id = nextId++;
  const response = new Promise<Message>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method} got no response within ${timeoutMs}ms`));
    }, timeoutMs);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
  input.write(`${JSON.stringify({ id, method, params })}\n`);
  return response;
}

async function command(type: string, sessionId: string | null, payload: Record<string, unknown>) {
  const response = await call("v4/command", {
    commandId: randomUUID(),
    clientId,
    sessionId,
    type,
    payload,
    issuedAt: Date.now(),
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, unknown>;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 20_000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Message;
      if (typeof message.method === "string") {
        if (message.id !== undefined) {
          const scope = (message.params as { scope?: string } | undefined)?.scope;
          const result =
            message.method === "session/requestRuntimePreferences"
              ? {
                  nativeSearchEnhancementsEnabled: false,
                  ...(scope === "runtime-materialization" && preferenceServers.length > 0
                    ? { inheritedMcpServers: preferenceServers }
                    : {}),
                }
              : {};
          input.write(`${JSON.stringify({ id: message.id, result })}\n`);
        }
        continue;
      }
      if (message.id === undefined || message.id === null) continue;
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input,
    output,
    presentationSurface: "desktop",
    version: "test",
  });
});

after(async () => {
  input.end();
  await agent.catch(() => undefined);
  await model.close();
  await home.cleanup();
});

test("a runtime built without inheritedMcpServers params starts the Host's inherited servers", { timeout: 60_000 }, async () => {
  const marker = join(home.home, "from-preferences.marker");
  preferenceServers = [stubServer("inherited_from_preferences", marker)];
  // A v4 createSession without `inheritedMcpServers`, like the rebuild of a released conversation.
  const ack = await command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const sent = await command("sendText", sessionId, { text: "Say hi" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await waitFor(() => existsSync(marker), "the inherited server from runtime preferences to start");
});

test("explicit inheritedMcpServers params win over the runtime-preferences answer", { timeout: 60_000 }, async () => {
  const fromPreferences = join(home.home, "ignored-preferences.marker");
  const fromParams = join(home.home, "from-params.marker");
  preferenceServers = [stubServer("inherited_ignored", fromPreferences)];
  const ack = await command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode: "yolo" },
    inheritedMcpServers: [stubServer("inherited_from_params", fromParams)],
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const sent = await command("sendText", sessionId, { text: "Say hi" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await waitFor(() => existsSync(fromParams), "the inherited server from params to start");
  // Give the runtime time to connect everything it was configured with.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(existsSync(fromPreferences), false, "the preferences answer must not add servers");
});
