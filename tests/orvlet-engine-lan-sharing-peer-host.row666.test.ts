// specs/orvlet-engine-lan-sharing.md, "Verification" (ledger row 666: use another device's models).
// Opt-in; skipped unless all of these are set:
//
//   ORVLET_ENGINE_TEST_BINARY=<built or installed orvlet-engine> \
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home whose Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit> \
//   ORVLET_ENGINE_LAN_TEST_ADDRESS=<one current private or Tailscale IPv4 address of this Mac> \
//   ORVLET_LAN_PEER_DOCKER_IMAGE=<glibc image already present on the peer's Docker daemon> \
//   DOCKER_HOST=<a Docker daemon on a separate host with its own network address> \
//   pnpm exec tsx --test tests/orvlet-engine-lan-sharing-peer-host.row666.test.ts
//
// This Mac shares a real model with Main's own LAN sharing code and the real engine (Bonjour off).
// A disposable container on the peer host then uses that model the two ways a second device would:
// the documented second-device helper (scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs, driven
// through a pseudo-terminal) and this branch's remote Orvlet server with an OpenAI-compatible
// provider pointing at the share, whose key comes from an API key helper command. The engine's
// client list must name the peer's address, and that address must not be one of this Mac's own,
// so a Docker setup that relays the traffic through a process on this Mac cannot pass. The key is
// a fresh random one; it reaches the container only on standard input.
//
// This is cross-host evidence over whatever network joins the two hosts (for a Colima VM, this
// Mac's virtual bridge). It is not a physically separate device on the Wi-Fi or Ethernet LAN.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { resolveDockerCommand } from "../packages/server/src/remote/docker-detect.ts";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";

// The version global must be set before any module that reads packages/shared/src/version.ts is
// evaluated (static imports are hoisted), so everything below that reaches it is imported dynamically.
const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { orvletEngineLanBaseUrl, orvletEngineLanViewSchema } = await import("../packages/shared/src/orvlet-engine-lan.ts");
const { buildOrvletEngineOptions, createOrvletEngineSupervisor } = await import("../packages/desktop/src/main/orvletEngine.ts");
const { createOrvletEngineLanSharing } = await import("../packages/desktop/src/main/orvletEngineLanSharing.ts");
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");

const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const HELPER = join(REPO_ROOT, "scripts", "orvlet-engine-lan-sharing-peer-acceptance.mjs");
const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY?.trim();
const modelHome = process.env.ORVLET_ENGINE_TEST_MODEL_HOME?.trim();
const lanAddress = process.env.ORVLET_ENGINE_LAN_TEST_ADDRESS?.trim();
const image = process.env.ORVLET_LAN_PEER_DOCKER_IMAGE?.trim();
const MODEL = process.env.ORVLET_ENGINE_TEST_MODEL?.trim() || "mlx-community/Qwen3-0.6B-4bit";
const KEY_FILE = "/root/.config/orvlet-lan-key";
const logger = { info: () => {}, warn: () => {} };

/** Test-only sealing: reversible, never used for a real key (the product uses Electron safeStorage). */
const testEncryption = {
  encrypt: async (plaintext: string) => `test-sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.replace(/^test-sealed:/, ""), "base64").toString("utf8"),
};

function ownIPv4Addresses(): Set<string> {
  return new Set(
    Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => entry.family === "IPv4")
      .map((entry) => entry.address),
  );
}

async function docker(args: string[], input?: string): Promise<string> {
  if (input === undefined) {
    const { stdout } = await exec(resolveDockerCommand(), args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  }
  const child = spawn(resolveDockerCommand(), args, { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  child.stdin.end(input);
  const [code] = (await once(child, "close")) as [number];
  assert.equal(code, 0, `docker ${args[0]} failed: ${stderr}`);
  return stdout;
}

/** Runs a short Node program on the peer; the key, when given, is its standard input. */
async function peerNode(container: string, source: string, stdin = ""): Promise<string> {
  return (await docker(["exec", "-i", container, "/opt/peer/node", "--input-type=module", "-e", source], stdin)).trim();
}

/**
 * Runs the second-device helper in a pseudo-terminal (util-linux `script`) on the peer and answers
 * each prompt only after it appears, the way a person would type.
 */
async function runHelperInTerminal(container: string, answers: Array<[prompt: string, answer: string]>): Promise<string> {
  const child = spawn(
    resolveDockerCommand(),
    ["exec", "-i", container, "script", "-q", "-e", "-c", "/opt/peer/node /opt/peer/helper.mjs", "/dev/null"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  let next = 0;
  const onOutput = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    while (next < answers.length && output.includes(answers[next]![0])) {
      child.stdin.write(`${answers[next]![1]}\r`);
      next += 1;
    }
    // util-linux `script` keeps running until its input ends, so close it once the helper is done.
    if (/On the serving Mac, confirm|Peer acceptance failed/u.test(output)) child.stdin.end();
  };
  child.stdout.on("data", onOutput);
  child.stderr.on("data", onOutput);
  const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
  const [code] = (await once(child, "close")) as [number];
  clearTimeout(timer);
  child.stdin.end();
  assert.equal(next, answers.length, `the helper did not ask every question:\n${output.slice(-2000)}`);
  assert.equal(code, 0, `the helper exited with ${code}:\n${output.slice(-2000)}`);
  return output;
}

async function waitFor(check: () => Promise<boolean>, label: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  assert.fail(`Timed out: ${label}`);
}

test(
  "a separate host uses this Mac's shared model through the helper and through Orvlet's own provider path",
  {
    skip:
      engineBinary && modelHome && lanAddress && image && process.env.DOCKER_HOST
        ? false
        : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ENGINE_LAN_TEST_ADDRESS, ORVLET_LAN_PEER_DOCKER_IMAGE and DOCKER_HOST",
    timeout: 900_000,
  },
  async (t) => {
    assert.ok(existsSync(RELEASE_DIR), `Build the local remote asset release first: ${RELEASE_DIR}`);
    const peerNodeBinary = join(RELEASE_DIR, "node", "linux-arm64", "node");
    assert.ok(existsSync(peerNodeBinary), `The release has no linux-arm64 Node: ${peerNodeBinary}`);
    const own = ownIPv4Addresses();
    const root = await mkdtemp(join(tmpdir(), "orvlet-lan-peer-host-"));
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
    const container = `orvlet-row666-${randomUUID().slice(0, 8)}`;
    let connection: RemoteConnection | undefined;
    t.after(async () => {
      await connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
      await docker(["rm", "-f", container]).catch(() => undefined);
      await sharing.stop().catch(() => undefined);
      await supervisor.dispose().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    });

    // This Mac: load a real model and share it on the LAN address (Bonjour off).
    const view = await sharing.view();
    assert.ok(view.interfaces.some((entry) => entry.address === lanAddress), `${lanAddress} is one of this Mac's LAN addresses`);
    assert.equal(view.status.enabled, false);
    await supervisor.load(MODEL);
    const loaded = supervisor.state().status?.model?.id;
    assert.ok(loaded, "the engine loaded the model");
    const started = orvletEngineLanViewSchema.parse(
      await sharing.start({ address: lanAddress!, port: 47_832 + Math.floor(Math.random() * 400), advertise: false, advertiseOpenAI: false }),
    );
    assert.equal(started.status.enabled, true);
    assert.deepEqual(started.status.advertised, []);
    const baseUrl = orvletEngineLanBaseUrl(started.status)!;
    assert.equal(baseUrl, `http://${lanAddress}:${started.status.port}/v1`);
    const key = await sharing.revealKey();
    assert.match(key, /^orvlet-lan-[0-9a-f]{64}$/u);

    // The peer host: a disposable container with the release's Linux Node and the helper.
    await docker(["run", "-d", "--pull=never", "--name", container, image!, "sleep", "infinity"]);
    await docker(["exec", container, "mkdir", "-p", "/opt/peer", "/root/project", "/root/.orvlet/v2", "/root/.config"]);
    await docker(["cp", peerNodeBinary, `${container}:/opt/peer/node`]);
    await docker(["cp", HELPER, `${container}:/opt/peer/helper.mjs`]);
    const peerAddresses = (await docker(["exec", container, "hostname", "-I"])).trim().split(/\s+/u);
    const peerKernel = (await docker(["exec", container, "uname", "-sr"])).trim();

    // 1. No key: refused, and counted as a refusal for the peer's address.
    const noKey = await peerNode(container, `const r = await fetch(${JSON.stringify(`${baseUrl}/models`)}); console.log(r.status);`);
    assert.equal(noKey, "401");

    // 2. The documented second-device helper, typed into a terminal on the peer.
    const helperOutput = await runHelperInTerminal(container, [
      ["Base URL from the serving Mac", baseUrl],
      ["Type SEND KEY OVER HTTP", "SEND KEY OVER HTTP"],
      ["LAN key (input hidden)", key],
    ]);
    assert.ok(!helperOutput.includes(key), "the helper never echoes the key");
    assert.match(helperOutput, new RegExp(`Peer acceptance passed for ${loaded!.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
    const streamed = helperOutput.split("Streamed response:")[1]?.split("On the serving Mac")[0]?.trim() ?? "";
    assert.ok(streamed.length > 0, `the shared model streamed text to the peer:\n${helperOutput.slice(-1500)}`);

    // 3. Orvlet on the peer: its provider uses the share, with the key from a helper command.
    await docker(["exec", "-i", container, "sh", "-c", `umask 077 && cat > ${KEY_FILE}`], key);
    assert.equal((await docker(["exec", container, "stat", "-c", "%a", KEY_FILE])).trim(), "600");
    await docker(
      ["exec", "-i", container, "sh", "-c", "cat > /root/.orvlet/v2/provider_config.json"],
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "studio-share",
                templateId: "local-openai-compatible",
                providerName: "Orvlet on the serving Mac",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "api-key", credentialSource: { type: "command", command: ["cat", KEY_FILE] } },
                  api: { type: "openai-chat-completions", baseUrl },
                  personalModelIds: [loaded],
                },
              },
            ],
          },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
          defaultModelSelection: { providerId: "studio-share", modelId: loaded },
        },
      }),
    );
    assert.ok(!(await docker(["exec", container, "cat", "/root/.orvlet/v2/provider_config.json"])).includes(key), "the provider file holds no key");
    connection = await connectRemote(await createRemoteBackend({ kind: "docker", container }), {
      localAssetReleaseDir: RELEASE_DIR,
      clientId: "row666-peer",
    });

    // Fetch models, run by the peer's own Orvlet host.
    const discovery = (await connection.services.providerSettingsService.discoverModels("studio-share" as never)) as {
      ok: boolean;
      models?: Array<{ modelId: string }>;
      message?: string;
    };
    assert.equal(discovery.ok, true, JSON.stringify(discovery));
    assert.deepEqual(discovery.models?.map((model) => model.modelId), [loaded]);

    // An agent task on the peer answered by the shared model.
    const agent = connection.services.orvletAgentService;
    const clientId = "row666-peer-client";
    const command = (type: string, sessionId: string | null, payload: Record<string, unknown>) =>
      agent.sendConversationCommandV4({
        workspacePath: "/root/project",
        envelope: { commandId: randomUUID(), clientId, sessionId, type, payload, issuedAt: Date.now() } as never,
      });
    const rows = async (sessionId: string) =>
      ((await agent.conversationRowsRangeV4({ workspacePath: "/root/project", sessionId, limit: 50 } as never)).rows as Array<{
        kind: string;
        text?: string;
      }>);
    const hello = await agent.helloConversationV4();
    await agent.initializeConversationV4({
      kind: "clientHello",
      protocolVersion: (hello as { protocolVersion: number }).protocolVersion,
      clientId,
      clientKind: "desktop",
      appVersion: RELEASE_VERSION,
      capabilities: { workspaceHookReviewUi: true },
    } as never);
    const preferences = agent.onDynamicSessionRuntimePreferencesRequest()((request) => {
      void agent.respondSessionRuntimePreferences({
        requestId: request.requestId,
        resolution: {
          status: "resolved",
          preferences: { askUserQuestionAutoResolutionEnabled: false, nativeSearchEnhancementsEnabled: true, memoryEnabled: false },
        },
      } as never);
    });
    t.after(() => preferences.dispose());
    const created = await command("createSession", null, { workspaceId: "/root/project", config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    assert.equal((await command("sendText", sessionId, { text: "Reply with one short sentence that contains the word ready." })).status, "accepted");
    let answer = "";
    let previous = "";
    let lastRows: Array<{ kind: string; text?: string }> = [];
    await waitFor(
      async () => {
        lastRows = await rows(sessionId);
        previous = answer;
        answer = lastRows.filter((row) => row.kind === "assistantText").map((row) => row.text ?? "").join("").trim();
        // Settled: the same non-empty answer on two reads in a row.
        return answer.length > 0 && answer === previous;
      },
      `an answer from the shared model on the peer (rows: ${JSON.stringify(lastRows).slice(0, 800)})`,
      240_000,
    );

    // This Mac's view: every request came from the peer's address, which is not one of this Mac's.
    const during = orvletEngineLanViewSchema.parse(await sharing.view());
    const clients = during.status.clients;
    assert.ok(clients.length > 0, "the share saw clients");
    for (const client of clients) {
      assert.ok(!own.has(client.address), `request from this Mac's own address ${client.address}; the peer must be a separate host`);
    }
    const peer = clients.find((client) => client.requests >= 4 && client.refused >= 1);
    assert.ok(peer, `the peer's address and its requests are listed: ${JSON.stringify(clients)}`);

    // Stop sharing: the peer can no longer connect.
    await connection.disposeAndWait({ timeoutMs: 15_000 });
    connection = undefined;
    const stopped = await sharing.stop();
    assert.equal(stopped.status.enabled, false);
    const afterStop = await peerNode(
      container,
      `try { await fetch(${JSON.stringify(`${baseUrl}/models`)}, { signal: AbortSignal.timeout(5000) }); console.log("reachable"); } catch (error) { console.log("unreachable:" + (error.cause?.code ?? error.name)); }`,
    );
    assert.match(afterStop, /^unreachable:/u);

    // The engine's own LAN log (typed fields only: client IP, method, route, status, reason; never the
    // key, headers or bodies), so the receipt can show which requests were served and refused.
    const engineLogPath = join(root, "data", "engine", "logs", "engine.log");
    const lanLog = existsSync(engineLogPath)
      ? readFileSync(engineLogPath, "utf8")
          .split("\n")
          .flatMap((line) => {
            try {
              const entry = JSON.parse(line) as { event?: string; fields?: Record<string, unknown> };
              return entry.event?.startsWith("lan.") ? [{ event: entry.event, ...entry.fields }] : [];
            } catch {
              return [];
            }
          })
      : [];
    assert.ok(!JSON.stringify(lanLog).includes(key), "the engine log never holds the key");
    for (const entry of lanLog) {
      const client = (entry as { client?: unknown; clientIP?: unknown; address?: unknown }).client;
      if (typeof client === "string") assert.ok(!own.has(client), `log entry from this Mac's own address: ${JSON.stringify(entry)}`);
    }

    console.log(
      JSON.stringify({
        servingAddress: lanAddress,
        port: started.status.port,
        model: loaded,
        peerKernel,
        peerContainerAddresses: peerAddresses,
        clients,
        helperStreamed: streamed.slice(0, 200),
        agentAnswer: answer.slice(0, 400),
        afterStop,
        lanLog,
      }),
    );
  },
);
