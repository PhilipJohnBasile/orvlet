// specs/orvlet-engine-lan-sharing.md, "Verification". Opt-in; skipped unless all three are set:
//
//   ORVLET_ENGINE_TEST_BINARY=<built or installed orvlet-engine> \
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home whose Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit> \
//   ORVLET_ENGINE_LAN_TEST_ADDRESS=<one current private or Tailscale IPv4 address of this Mac> \
//   pnpm exec tsx --test tests/orvlet-engine-lan-sharing-real-interface.test.ts
//
// Main's own LAN sharing code (settings file, key, address check, control parameters) drives the
// real engine process through Main's supervisor. The engine loads a real local model, and sharing
// is turned on for the given non-loopback address with Bonjour off, after another listener has
// taken the preferred port on that address, so port auto-select must move to the next one. Requests
// then go to that address from this process, the way a device on the network would send them.
// This proves the production bind, port selection, key check, route allowlist and relay on a real
// interface; it does not prove that a second device can reach the port (firewall, Wi-Fi client
// isolation, macOS Local Network permission for the Orvlet app). Do not run it on an untrusted
// network. Never downloads anything; the key is a fresh random one sealed by a test-only cipher.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { orvletEngineLanBaseUrl, orvletEngineLanViewSchema } from "../packages/shared/src/orvlet-engine-lan.ts";
import { buildOrvletEngineOptions, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { createOrvletEngineLanSharing } from "../packages/desktop/src/main/orvletEngineLanSharing.ts";
import { discoverProviderModels } from "../packages/services/src/model-provider/providerModelDiscovery.ts";
import { lanPortNote } from "../packages/ui/src/settings/model-library/engineMonitorShared.ts";

const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY?.trim();
const modelHome = process.env.ORVLET_ENGINE_TEST_MODEL_HOME?.trim();
const lanAddress = process.env.ORVLET_ENGINE_LAN_TEST_ADDRESS?.trim();
const MODEL = process.env.ORVLET_ENGINE_TEST_MODEL?.trim() || "mlx-community/Qwen3-0.6B-4bit";
const logger = { info: () => {}, warn: () => {} };

/** Test-only sealing: reversible, never used for a real key (the product uses Electron safeStorage). */
const testEncryption = {
  encrypt: async (plaintext: string) => `test-sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.replace(/^test-sealed:/, ""), "base64").toString("utf8"),
};

function listen(server: Server, port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, host, () => resolve(true));
  });
}

function refusesConnection(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(3_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
  });
}

test(
  "the real engine shares its loaded model on a real LAN address, moving past a taken preferred port",
  {
    skip:
      engineBinary && modelHome && lanAddress
        ? false
        : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_ENGINE_TEST_MODEL_HOME and ORVLET_ENGINE_LAN_TEST_ADDRESS",
    timeout: 300_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-lan-real-"));
    const blocker = createServer((socket) => socket.destroy());
    const supervisor = createOrvletEngineSupervisor({
      executablePath: engineBinary!,
      env: {},
      logger,
      engineOptions: () => ({ ...buildOrvletEngineOptions({}, join(root, "data"), modelHome!), idleUnloadSeconds: 900 }),
      startTimeoutMs: 60_000,
    });
    const sharing = createOrvletEngineLanSharing({
      engine: supervisor,
      filePath: join(root, "engine-lan-sharing.json"),
      encryption: testEncryption,
      networkInterfaces: () => networkInterfaces(),
      hostName: () => hostname(),
      logger,
    });
    t.after(async () => {
      await sharing.stop().catch(() => undefined);
      await supervisor.dispose().catch(() => undefined);
      blocker.close();
      await rm(root, { recursive: true, force: true });
    });

    const view = await sharing.view();
    assert.ok(
      view.interfaces.some((entry) => entry.address === lanAddress),
      `${lanAddress} is one of this Mac's LAN or Tailscale addresses (${view.interfaces.map((entry) => entry.address).join(", ")})`,
    );
    assert.equal(view.status.enabled, false, "nothing listens on the network before the user turns sharing on");

    // Another program holds the preferred port on this address.
    let preferred = 0;
    for (let candidate = 47_832 + Math.floor(Math.random() * 400); candidate < 49_000; candidate += 10) {
      if (await listen(blocker, candidate, lanAddress!)) {
        preferred = candidate;
        break;
      }
    }
    assert.ok(preferred > 0, "a preferred port could be taken on the LAN address");

    await supervisor.load(MODEL);
    const loaded = supervisor.state().status?.model?.id;
    assert.ok(loaded, "the engine loaded the model");

    const started = orvletEngineLanViewSchema.parse(
      await sharing.start({ address: lanAddress!, port: preferred, advertise: false, advertiseOpenAI: false }),
    );
    const status = started.status;
    assert.equal(status.enabled, true);
    assert.equal(status.address, lanAddress);
    assert.equal(status.scheme, "http");
    assert.deepEqual(status.advertised, [], "Bonjour stays off when the user turned it off");
    assert.equal(status.preferredPort, preferred);
    assert.ok(status.port && status.port > preferred && status.port < preferred + 10, `auto-selected ${status.port} after ${preferred}`);
    assert.equal(lanPortNote(status), `Using port ${status.port} (${preferred} was in use).`);
    const baseUrl = orvletEngineLanBaseUrl(status);
    assert.equal(baseUrl, `http://${lanAddress}:${status.port}/v1`);
    assert.equal(await refusesConnection("127.0.0.1", status.port!), true, "the share binds only the chosen address");

    const key = await sharing.revealKey();
    assert.match(key, /^orvlet-lan-[0-9a-f]{64}$/);
    const fileText = await readFile(join(root, "engine-lan-sharing.json"), "utf8");
    assert.doesNotMatch(fileText, new RegExp(key), "the key is stored sealed");

    const noKey = await fetch(`${baseUrl}/models`);
    assert.equal(noKey.status, 401);
    const health = await fetch(`http://${lanAddress}:${status.port}/health`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(health.status, 403, "engine routes outside the list are refused even with the key");
    const fromPage = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${key}`, origin: "http://example.test" } });
    assert.equal(fromPage.status, 403, "a web page never gets ambient access");

    const models = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(models.status, 200);
    const listed = (await models.json()) as { data?: Array<{ id?: string }> };
    assert.ok(listed.data?.some((entry) => entry.id === loaded), JSON.stringify(listed));

    const chat = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: loaded,
        messages: [{ role: "user", content: "Reply with the single word: ready" }],
        max_tokens: 24,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    const answer = (await chat.json()) as { choices?: Array<{ message?: { content?: string } }> };
    assert.equal(chat.status, 200, JSON.stringify(answer).slice(0, 400));
    assert.ok((answer.choices?.[0]?.message?.content ?? "").trim().length > 0, "the shared model answered over the LAN address");

    const notLoaded = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "some-other/model", messages: [{ role: "user", content: "Hi" }], max_tokens: 4 }),
    });
    assert.equal(notLoaded.status, 404, "a device on the network never loads a model");
    await notLoaded.text();

    // The other side: Orvlet's own provider discovery, given the share's address and key the way a
    // second Mac's user enters them, lists the shared model.
    const discovered = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: baseUrl!, apiKey: key });
    assert.ok(discovered.models.some((model) => model.modelId === loaded), JSON.stringify(discovered.models));

    const during = orvletEngineLanViewSchema.parse(await sharing.view());
    const client = during.status.clients.find((entry) => entry.address === lanAddress);
    assert.ok(client, `the client list names the requesting address: ${JSON.stringify(during.status.clients)}`);
    assert.ok(client.requests >= 2 && client.refused >= 1, JSON.stringify(client));

    const stopped = await sharing.stop();
    assert.equal(stopped.status.enabled, false);
    assert.equal(await refusesConnection(lanAddress!, status.port!), true, "nothing listens on the network after Stop sharing");
  },
);
