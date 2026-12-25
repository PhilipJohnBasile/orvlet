// Agent launcher keys against the real Orvlet Engine process (specs/agent-launchers.md, "The Orvlet
// Engine (agent keys)"). Main's sealed agent-key store sends hash-only `agentKeysSet` to the engine's
// own control channel; the Local Host's launcher Set up writes OpenCode's config pointing at the
// engine's fixed loopback key gateway with that target's key. The key in the written config is
// accepted by the real engine for model listing, a made-up agent key is refused, the agent key gets
// no management route, and Restore revokes it at the engine. Temporary home; no model weights and
// no network. Skipped without a built engine
// (packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine or ORVLET_ENGINE_TEST_BINARY).
// Run: pnpm exec tsx --test tests/orvlet-engine-agent-keys-process.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createOrvletEngineApiKeys } from "../packages/desktop/src/main/orvletEngineApiKeys.ts";
import { createOrvletEngineAgentKeys } from "../packages/desktop/src/main/orvletEngineAgentKeys.ts";
import {
  createAgentLauncherService,
  type AgentLauncherEngineAccess,
} from "../packages/services/src/agent-launchers/agentLauncherService.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine");
const available = (await freshEngineBinary(binary)) !== null;

function call(port: number, method: string, path: string, key: string | undefined, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: {
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("OpenCode Set up against the real Engine: the written key lists models, Restore revokes it", { skip: !available && "no engine binary", timeout: 120_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-keys-process-"));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: "cd".repeat(32),
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 20_000,
  });
  const launcher = { disposeAll: () => undefined } as { disposeAll(): void };
  try {
    const apiKeys = createOrvletEngineApiKeys({
      engine: { apiKeys: (method, params) => engine.request(method, params, { timeoutMs: 10_000 }) },
      filePath: join(home, "engine-api-keys.json"),
      logger: { info() {}, warn() {} },
    });
    // The user configures a fixed gateway port (required for Set up).
    const port = await freePort();
    assert.equal((await apiKeys.setPort({ fixed: true, port })).gateway?.port ?? port, port);
    // Main's sealed store (a reversible stand-in for safeStorage); every change goes to the engine as hashes.
    const sent: unknown[] = [];
    const agentKeys = createOrvletEngineAgentKeys({
      filePath: join(home, "engine-agent-keys.json"),
      encryption: {
        encrypt: async (plain) => Buffer.from(plain, "utf8").toString("base64"),
        decrypt: async (sealed) => Buffer.from(sealed, "base64").toString("utf8"),
      },
      onChange: async (params) => {
        sent.push(params);
        await engine.request("agentKeysSet", { agentKeys: params }, { timeoutMs: 10_000 });
      },
    });
    const sync = async () => {
      const params = await agentKeys.engineParams();
      sent.push(params);
      await engine.request("agentKeysSet", { agentKeys: params }, { timeoutMs: 10_000 });
    };
    // The Local Host's engine access, answered like Main's request handler (orvletEngineRequests.ts).
    const access: AgentLauncherEngineAccess = {
      apiKeys: async () => {
        const view = await apiKeys.view();
        return { keys: [], port: view.port, gateway: view.gateway ?? null } as never;
      },
      agentLauncherKeys: () => agentKeys.list(),
      agentLauncherKeyForSetup: async ({ targetId }) => {
        const key = await agentKeys.ensure({ targetId, label: "OpenCode" });
        await sync();
        return { baseUrl: `http://127.0.0.1:${port}/v1`, key: key.key };
      },
      agentLauncherKeyForLaunch: async () => {
        throw new Error("Launch needs a loaded model; not part of this test.");
      },
      agentLauncherKeyCopy: (id) => agentKeys.reveal(id),
      agentLauncherKeyRevoke: async (id) => {
        await agentKeys.revoke(id);
      },
    };
    const service = createAgentLauncherService({
      env: () => ({ HOME: home, PATH: "" }),
      stateDir: join(home, "agent-launchers"),
      orvletEngine: access,
    });
    launcher.disposeAll = () => service.disposeAll();
    const request = {
      targetId: "opencode" as const,
      endpoint: { source: "orvlet-engine" as const, protocol: "openai-chat" as const },
      model: "local-coder",
    };
    const preview = await service.previewSetup({ request });
    assert.match(preview.after, /\[hidden Orvlet agent key\]/u);
    await service.applySetup({ request, beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 });

    // What OpenCode would read from its own config.
    const config = JSON.parse(await readFile(join(home, ".config", "opencode", "opencode.json"), "utf8")) as {
      provider: Record<string, { options: { baseURL: string; apiKey: string }; models?: Record<string, unknown> }>;
    };
    const entry = config.provider["orvlet-local"]!;
    assert.equal(entry.options.baseURL, `http://127.0.0.1:${port}/v1`);
    assert.match(entry.options.apiKey, /^orvlet-agent-[0-9a-f]{64}$/u);
    assert.ok(entry.models && "local-coder" in entry.models, "the user's model selection is written");
    // The engine never got the raw key: only ids and hashes.
    assert.ok(!JSON.stringify(sent).includes(entry.options.apiKey));

    // The gateway listener comes up asynchronously after the key set is applied.
    let models: { status: number; text: string } | undefined;
    for (let attempt = 0; attempt < 50 && !models; attempt += 1) {
      models = await call(port, "GET", "/v1/models", entry.options.apiKey).catch(async () => {
        await new Promise((done) => setTimeout(done, 100));
        return undefined;
      });
    }
    assert.ok(models, "the key gateway listens on the fixed port");
    assert.equal(models.status, 200, models.text);
    assert.equal((await call(port, "GET", "/v1/models", `orvlet-agent-${"0".repeat(64)}`)).status, 401, "a made-up agent key");
    assert.equal((await call(port, "GET", "/v1/models", undefined)).status, 401, "no key");
    assert.equal((await call(port, "GET", "/orvlet/metrics", entry.options.apiKey)).status, 403, "no management route");
    // Inference passes authentication but never loads a model for a key.
    const chat = await call(port, "POST", "/v1/chat/completions", entry.options.apiKey, { model: "local-coder", messages: [{ role: "user", content: "Hi" }] });
    assert.notEqual(chat.status, 401, chat.text);
    assert.notEqual(chat.status, 403, chat.text);

    // Restore removes the config and revokes the target key at the engine.
    await service.restoreSetup({ targetId: "opencode" });
    await assert.rejects(readFile(join(home, ".config", "opencode", "opencode.json")), { code: "ENOENT" });
    // With no key left the engine stops the gateway; either way the revoked key no longer works.
    const afterRevoke = await call(port, "GET", "/v1/models", entry.options.apiKey).catch((error: NodeJS.ErrnoException) => error.code);
    assert.ok(afterRevoke === "ECONNREFUSED" || (typeof afterRevoke === "object" && afterRevoke.status === 401), `revoked at the engine: ${JSON.stringify(afterRevoke)}`);
    assert.deepEqual(await agentKeys.list(), []);
  } finally {
    launcher.disposeAll();
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
});
