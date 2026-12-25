import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FOUNDATION_MODELS_BASE_URL_ENV,
  FOUNDATION_MODELS_STATE_FILE_ENV,
  FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT,
  FoundationModelsUnavailableError,
  isFoundationModelsBridgeUnavailable,
  isWellKnownFoundationModelsBaseUrl,
  resolveFoundationModelsAuthHeaders,
  resolveFoundationModelsBaseUrl,
} from "../packages/shared/src/foundation-models-endpoint.ts";
import {
  FOUNDATION_MODELS_BRIDGE_DISABLE_ENV,
  FOUNDATION_MODELS_BRIDGE_PORT_ENV,
  foundationModelsHelperEnv,
  launchFoundationModelsBridge,
  planFoundationModelsBridge,
} from "../packages/desktop/src/main/foundationModelsBridgePlan.ts";
import { parseFoundationModelsReadinessPort } from "../packages/desktop/src/main/foundationModelsProcess.ts";

// specs/foundation-models-supervision.md, "Port and endpoint".

function recordingLogger() {
  const lines: string[] = [];
  return { lines, logger: { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) } };
}

test("requests to the well-known endpoint follow this instance's bridge; other URLs are unchanged", () => {
  const env = { [FOUNDATION_MODELS_BASE_URL_ENV]: "http://127.0.0.1:54321/v1" };
  assert.equal(resolveFoundationModelsBaseUrl("http://127.0.0.1:18090/v1", env), "http://127.0.0.1:54321/v1");
  assert.equal(resolveFoundationModelsBaseUrl("http://localhost:18090/v1/", env), "http://127.0.0.1:54321/v1/");
  assert.equal(resolveFoundationModelsBaseUrl("http://127.0.0.1:18090", env), "http://127.0.0.1:54321");
  assert.equal(resolveFoundationModelsBaseUrl("http://127.0.0.1:11434/v1", env), "http://127.0.0.1:11434/v1");
  assert.equal(resolveFoundationModelsBaseUrl("https://api.example.com:18090/v1", env), "https://api.example.com:18090/v1");
  assert.equal(resolveFoundationModelsBaseUrl("http://192.168.1.5:18090/v1", env), "http://192.168.1.5:18090/v1");
  // A process not started by a desktop instance has no value: the configured URL is used unchanged.
  assert.equal(resolveFoundationModelsBaseUrl("http://127.0.0.1:18090/v1", {}), "http://127.0.0.1:18090/v1");
  assert.equal(isWellKnownFoundationModelsBaseUrl("http://[::1]:18090/v1"), true);
  assert.equal(isWellKnownFoundationModelsBaseUrl("not a url"), false);
});

test("without a bridge of this instance, well-known requests fail instead of reaching port 18090", () => {
  for (const published of [FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT, "https://evil.example/v1", "garbage"]) {
    const env = { [FOUNDATION_MODELS_BASE_URL_ENV]: published };
    assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", env), true, published);
    assert.throws(
      () => resolveFoundationModelsBaseUrl("http://localhost:18090/v1", env),
      (error: unknown) =>
        error instanceof FoundationModelsUnavailableError &&
        /Apple Foundation Models are not running in this window/.test(error.message),
    );
    // Other providers are unaffected.
    assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:11434/v1", env), false);
    assert.equal(resolveFoundationModelsBaseUrl("http://127.0.0.1:11434/v1", env), "http://127.0.0.1:11434/v1");
  }
  assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", {}), false);
  assert.equal(
    isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", { [FOUNDATION_MODELS_BASE_URL_ENV]: "http://127.0.0.1:5/v1" }),
    false,
  );
});

test("the readiness line's port is parsed from the helper's own announcement", () => {
  assert.equal(parseFoundationModelsReadinessPort("orvlet-foundation-models listening on 127.0.0.1:18090"), 18090);
  assert.equal(parseFoundationModelsReadinessPort("listening on 127.0.0.1:54321"), 54321);
  assert.equal(parseFoundationModelsReadinessPort("listening on loopback"), undefined);
  assert.equal(parseFoundationModelsReadinessPort("listening on 127.0.0.1:99999"), undefined);
});

async function hold(port: number): Promise<Server> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve());
  });
  return server;
}

async function freePort(): Promise<number> {
  const server = await hold(0);
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * A stand-in helper with the real helper's contract: binds exactly `--host`/`--port` (0: any free
 * port), prints "listening on <host>:<port>" with the bound port, exits 3 when the address is taken.
 * It pauses before binding so that concurrent starts overlap.
 */
async function fakeHelper(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-fm-race-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "helper");
  await writeFile(
    path,
    `#!${process.execPath}
const net = require("node:net");
const args = process.argv.slice(2);
const host = args[args.indexOf("--host") + 1];
const port = Number(args[args.indexOf("--port") + 1]);
setTimeout(() => {
  const server = net.createServer();
  server.once("error", (error) => { process.stderr.write("failed to listen: " + error.code + "\\n"); process.exit(3); });
  server.listen({ host, port, exclusive: true }, () => {
    process.stdout.write("orvlet-foundation-models listening on " + host + ":" + server.address().port + "\\n");
  });
}, 50);
process.on("SIGTERM", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return path;
}

function recordingLoggerFor() {
  return recordingLogger().logger;
}

test("two instances starting at once each publish the port their own helper bound", async (t) => {
  const executablePath = await fakeHelper(t);
  // Stands in for 18090, so the test never touches the real well-known port.
  const wellKnown = await freePort();
  const plan = { port: wellKnown, source: "default" as const };
  const envA: Record<string, string | undefined> = {};
  const envB: Record<string, string | undefined> = {};
  const [a, b] = await Promise.all([
    launchFoundationModelsBridge({ plan, env: envA, executablePath, logger: recordingLoggerFor() }),
    launchFoundationModelsBridge({ plan, env: envB, executablePath, logger: recordingLoggerFor() }),
  ]);
  t.after(async () => {
    await a?.stop();
    await b?.stop();
  });
  assert.ok(a && b, "both instances have a helper");
  assert.notEqual(a.port, b.port, "the loser never shares the winner's helper");
  assert.deepEqual([a.source, b.source].sort(), ["default", "fallback"]);
  assert.equal(envA[FOUNDATION_MODELS_BASE_URL_ENV], `http://127.0.0.1:${a.port}/v1`);
  assert.equal(envB[FOUNDATION_MODELS_BASE_URL_ENV], `http://127.0.0.1:${b.port}/v1`);
  // Each published endpoint is served by that instance's own helper: stopping A leaves B reachable.
  await a.stop();
  assert.equal(envA[FOUNDATION_MODELS_BASE_URL_ENV], FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT);
  const probe = await hold(a.port); // A's port is free again
  probe.close();
  await assert.rejects(hold(b.port), /EADDRINUSE/);
});

test("an explicit port that is taken leaves the endpoint unavailable", async (t) => {
  const executablePath = await fakeHelper(t);
  const taken = await hold(0);
  t.after(() => new Promise<void>((resolve) => taken.close(() => resolve())));
  const port = (taken.address() as { port: number }).port;
  const env: Record<string, string | undefined> = { [FOUNDATION_MODELS_BASE_URL_ENV]: FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT };
  const launch = await launchFoundationModelsBridge({
    plan: { port, source: "explicit" },
    env,
    executablePath,
    logger: recordingLoggerFor(),
  });
  assert.equal(launch, null);
  assert.equal(env[FOUNDATION_MODELS_BASE_URL_ENV], FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT);
});

test("the plan publishes no endpoint before the helper reports one, and drops inherited ones", async () => {
  const env: Record<string, string | undefined> = {
    [FOUNDATION_MODELS_BASE_URL_ENV]: "http://127.0.0.1:1/v1", // inherited from another instance
  };
  const { logger } = recordingLogger();
  const plan = await planFoundationModelsBridge({ env, logger });
  assert.deepEqual(plan, { port: 18090, source: "default" });
  assert.equal(env[FOUNDATION_MODELS_BASE_URL_ENV], FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT);
});

test("test instances can pin the port or disable the bridge, and inherited endpoints are dropped", async () => {
  const { logger } = recordingLogger();
  const pinned = await planFoundationModelsBridge({
    env: { [FOUNDATION_MODELS_BRIDGE_PORT_ENV]: "18123" },
    logger,
  });
  assert.deepEqual(pinned, { port: 18123, source: "explicit" });

  const env: Record<string, string | undefined> = {
    [FOUNDATION_MODELS_BRIDGE_DISABLE_ENV]: "1",
    [FOUNDATION_MODELS_BASE_URL_ENV]: "http://127.0.0.1:1/v1",
  };
  assert.equal(await planFoundationModelsBridge({ env, logger }), null);
  // Disabled: requests to the stored 18090 URL fail rather than reach another instance's helper.
  assert.equal(env[FOUNDATION_MODELS_BASE_URL_ENV], FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT);
  assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", env), true);

  // An invalid explicit port is reported and ignored.
  const { lines, logger: invalidLogger } = recordingLogger();
  const fallback = await planFoundationModelsBridge({
    env: { [FOUNDATION_MODELS_BRIDGE_PORT_ENV]: "99999" },
    logger: invalidLogger,
  });
  assert.equal(fallback?.source, "default");
  assert.ok(lines.some((line) => line.includes("ignoring")));

  // The helper never reads an address override from Main's environment.
  const helperEnv = foundationModelsHelperEnv({
    ORVLET_FOUNDATION_MODELS_PORT: "1",
    ORVLET_FOUNDATION_MODELS_HOST: "0.0.0.0",
    PATH: "/usr/bin",
  });
  assert.deepEqual(helperEnv, { PATH: "/usr/bin" });
});

test("model requests to the stored 18090 URL fail clearly when this window has no bridge", async () => {
  const { AiSdkModelExecution } = await import("../apps/orvlet-cli/packages/adapters/src/model/model-execution.ts");
  const { classifyModelFailure } = await import("../apps/orvlet-cli/packages/adapters/src/model/failure-classifier.ts");
  const { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } = await import(
    "../packages/provider/src/index.ts"
  );
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({}),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18090/v1" }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const request = async (published: string) => {
    const urls: string[] = [];
    // The spy stands in for the network: nothing is ever sent to a real port.
    const transport = (async (input: string | URL | Request) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response(JSON.stringify({ error: { message: "stop here" } }), { status: 418 });
    }) as typeof fetch;
    const execution = new AiSdkModelExecution({ env: { [FOUNDATION_MODELS_BASE_URL_ENV]: published } }, { transport });
    const { model } = execution
      .bindModel({
        providerId: "apple",
        modelId: "apple-foundation-model",
        providerConfig: registry.config,
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      })
      .resolveRequest({});
    const error = await (model as { doGenerate: (options: unknown) => Promise<unknown> })
      .doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    return { urls, error };
  };

  const unavailable = await request(FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT);
  assert.deepEqual(unavailable.urls, [], "nothing is sent to port 18090");
  const failure = classifyModelFailure(unavailable.error);
  assert.match(failure.message, /Apple Foundation Models are not running in this window/);
  assert.equal(failure.retryable, false);

  const published = await request("http://127.0.0.1:54321/v1");
  assert.equal(published.urls.length, 1);
  assert.ok(published.urls[0]!.startsWith("http://127.0.0.1:54321/v1/"), published.urls[0]);
});

test("live state file updates endpoint and stdin bearer token after async start and crash restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fm-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFilePath = join(dir, "bridge-state.json");
  const tokenLogPath = join(dir, "tokens.log");
  const pidLogPath = join(dir, "pids.log");
  const helperPath = join(dir, "crashing-helper.cjs");
  await writeFile(
    helperPath,
    `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
const readline = require("node:readline");
const args = process.argv.slice(2);
const host = args[args.indexOf("--host") + 1];
const port = Number(args[args.indexOf("--port") + 1]);
const useStdinAuth = args.includes("--auth-stdin");
function start(token) {
  fs.appendFileSync(${JSON.stringify(tokenLogPath)}, token + "\\n");
  fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");
  const server = net.createServer();
  server.once("error", () => process.exit(3));
  server.listen({ host, port, exclusive: true }, () => {
    process.stdout.write("orvlet-foundation-models listening on " + host + ":" + server.address().port + "\\n");
  });
  process.on("SIGTERM", () => process.exit(0));
}
if (useStdinAuth) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.once("line", (line) => { rl.close(); start(line.trim()); });
} else {
  start("");
}
`,
    { mode: 0o755 },
  );

  const env: Record<string, string | undefined> = {};
  const plan = await planFoundationModelsBridge({ env, logger: recordingLoggerFor(), stateFilePath });
  assert.ok(plan);
  assert.equal(env[FOUNDATION_MODELS_STATE_FILE_ENV], stateFilePath);
  assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", env), true);

  const port = await freePort();
  const launch = await launchFoundationModelsBridge({
    plan: { port, source: "default" },
    env,
    executablePath: helperPath,
    logger: recordingLoggerFor(),
    restartBackoff: { immediateLimit: 1, baseDelayMs: 25, maxDelayMs: 100, windowMs: 10_000, maxAttempts: 3 },
  });
  t.after(async () => {
    await launch?.stop();
  });
  assert.ok(launch);

  // A Host that inherited ONLY the state file path + initial "unavailable" env resolves live URL + Bearer token.
  const hostInheritedEnv = {
    [FOUNDATION_MODELS_BASE_URL_ENV]: FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT,
    [FOUNDATION_MODELS_STATE_FILE_ENV]: stateFilePath,
  };
  assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", hostInheritedEnv), false);
  assert.equal(resolveFoundationModelsBaseUrl("http://127.0.0.1:18090/v1", hostInheritedEnv), launch.baseUrl);
  const firstHeaders = resolveFoundationModelsAuthHeaders("http://127.0.0.1:18090/v1", hostInheritedEnv);
  assert.match(firstHeaders?.authorization ?? "", /^Bearer [a-f0-9]{64}$/);

  // Simulate an unexpected crash of the first helper and verify automatic restart with a fresh token.
  const firstPid = Number((await readFile(pidLogPath, "utf8")).trim().split("\n")[0]);
  process.kill(firstPid, "SIGKILL");
  const deadline = Date.now() + 5_000;
  let restartedHeaders: Record<string, string> | undefined;
  while (Date.now() < deadline) {
    const current = resolveFoundationModelsAuthHeaders("http://127.0.0.1:18090/v1", hostInheritedEnv);
    if (current?.authorization && current.authorization !== firstHeaders?.authorization) {
      restartedHeaders = current;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(restartedHeaders, "supervisor restarted the crashed bridge and rotated the bearer token");
  const tokens = (await readFile(tokenLogPath, "utf8")).trim().split("\n");
  assert.equal(tokens.length, 2);
  assert.equal(restartedHeaders.authorization, `Bearer ${tokens[1]}`);

  await launch.stop();
  assert.equal(isFoundationModelsBridgeUnavailable("http://127.0.0.1:18090/v1", hostInheritedEnv), true);
});

const REAL_BRIDGE_BIN = join(
  import.meta.dirname,
  "../packages/desktop/resources/foundation-models/orvlet-foundation-models",
);

function rawHttp(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test(
  "real orvlet-foundation-models binary enforces Host, Origin, --auth-stdin Bearer, and /prewarm PCC entitlement",
  { skip: process.platform !== "darwin" || !existsSync(REAL_BRIDGE_BIN) },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-fm-real-auth-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stateFilePath = join(dir, "state.json");
    const env: Record<string, string | undefined> = {};
    await planFoundationModelsBridge({ env, logger: recordingLoggerFor(), stateFilePath });
    const port = await freePort();
    const launch = await launchFoundationModelsBridge({
      plan: { port, source: "explicit" },
      env,
      executablePath: REAL_BRIDGE_BIN,
      logger: recordingLoggerFor(),
    });
    assert.ok(launch, "real bridge started with --auth-stdin");
    t.after(async () => {
      await launch.stop();
    });

    const authHeaders = resolveFoundationModelsAuthHeaders("http://127.0.0.1:18090/v1", env);
    assert.ok(authHeaders?.authorization);

    // 1. Missing bearer token -> 401 unauthorized
    const unauth = await rawHttp(launch.port, { method: "GET", path: "/health" });
    assert.equal(unauth.status, 401, unauth.body);
    assert.match(unauth.body, /unauthorized/);

    // 2. Wrong bearer token -> 401 unauthorized
    const wrongAuth = await rawHttp(launch.port, {
      method: "GET",
      path: "/health",
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(wrongAuth.status, 401, wrongAuth.body);

    // 3. Valid bearer token -> 200 OK
    const authed = await rawHttp(launch.port, {
      method: "GET",
      path: "/health",
      headers: { Authorization: authHeaders.authorization },
    });
    assert.equal(authed.status, 200, authed.body);

    // 4. Cross-origin Origin header -> 403 cross_origin_forbidden
    const crossOrigin = await rawHttp(launch.port, {
      method: "GET",
      path: "/health",
      headers: {
        Authorization: authHeaders.authorization,
        Origin: "https://evil.example",
      },
    });
    assert.equal(crossOrigin.status, 403, crossOrigin.body);
    assert.match(crossOrigin.body, /cross_origin_forbidden/);

    // 5. Non-loopback Host header (DNS rebinding) -> 403 invalid_host
    const badHost = await rawHttp(launch.port, {
      method: "GET",
      path: "/health",
      headers: {
        Host: "evil.example:18090",
        Authorization: authHeaders.authorization,
      },
    });
    assert.equal(badHost.status, 403, badHost.body);
    assert.match(badHost.body, /invalid_host/);

    // 6. POST /prewarm for unentitled PCC -> 403 private_cloud_compute_entitlement_required
    const body = JSON.stringify({ model: "apple-private-cloud-compute" });
    const pccPrewarm = await rawHttp(launch.port, {
      method: "POST",
      path: "/prewarm",
      headers: {
        Authorization: authHeaders.authorization,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      },
      body,
    });
    assert.equal(pccPrewarm.status, 403, pccPrewarm.body);
    assert.match(pccPrewarm.body, /private_cloud_compute_entitlement_required/);
  },
);
