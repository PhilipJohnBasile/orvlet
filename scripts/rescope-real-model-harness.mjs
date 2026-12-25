// Shared harness for scripts/verify-rescope-domain-real-model.mjs: a real GGUF served by
// llama-server on a free 127.0.0.1 port, a counting loopback proxy in front of it, a disposable
// HOME with that provider, and a runner for the built `orvlet` CLI. Everything started here stops
// with the process; nothing contacts a host outside this Mac.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

export const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
export const PROVIDER = "local";
export const MODEL = "qwen3-4b-instruct";
export const MODEL_ID = `${PROVIDER}/${MODEL}`;

const owned = new Set();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.once(signal, () => {
    for (const child of owned) child.kill("SIGTERM");
    setTimeout(() => process.exit(143), 3000).unref();
  });
}
export function stopAll() {
  for (const child of owned) child.kill("SIGTERM");
}

export function isolatedEnv(home) {
  return {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet"), ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: resolve(import.meta.dirname, "../config/provider/orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(home, ".orvlet", "v2", "provider_config.json"),
    ORVLET_MCP_BRIDGE_FILE: join(home, "no-bridge", "bridge.json"), ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: join(home, "test-keychain"), NO_COLOR: "1",
  };
}

function freePort() {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });
}

export async function startLlama({ server, model, contextWindow }) {
  const port = await freePort();
  const child = spawn(server, ["-m", model, "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", String(contextWindow), "-ngl", "99"], { stdio: ["ignore", "pipe", "pipe"] });
  owned.add(child);
  child.once("exit", () => owned.delete(child));
  let log = "";
  child.stderr.on("data", (c) => (log = (log + c).slice(-20_000)));
  child.stdout.on("data", (c) => (log = (log + c).slice(-20_000)));
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) break;
    } catch {}
    if (child.exitCode !== null) throw new Error(`llama-server exited: ${log.slice(-800)}`);
    if (Date.now() > deadline) throw new Error("llama-server did not become ready");
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  const props = await (await fetch(`http://127.0.0.1:${port}/props`)).json();
  const version = await new Promise((ok) => {
    const v = spawn(server, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    v.stdout.on("data", (c) => (out += c));
    v.stderr.on("data", (c) => (out += c));
    v.once("close", () => ok(out.trim().split("\n").filter((l) => /version/iu.test(l)).join(" ")));
  });
  return { port, child, props, version, stop: () => child.kill("SIGTERM") };
}

export async function startCountingProxy(targetPort) {
  const port = await freePort();
  const counter = { chat: 0, other: 0, bodies: [] };
  const server = createHttpServer((incoming, outgoing) => {
    const isChat = incoming.method === "POST" && (incoming.url ?? "").endsWith("/chat/completions");
    if (isChat) counter.chat += 1;
    else counter.other += 1;
    const chunks = [];
    incoming.on("data", (c) => chunks.push(c));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      if (isChat) counter.bodies.push(body.toString("utf8"));
      const upstream = httpRequest({ host: "127.0.0.1", port: targetPort, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host: `127.0.0.1:${targetPort}` } }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      upstream.on("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      });
      upstream.end(body);
    });
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  return { port, counter, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

export async function writeProvider(home, port, contextWindow) {
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "provider_config.json"), JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{ providerId: PROVIDER, templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
        config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [MODEL] } }] },
      modelConfigRules: { providerModelRules: [{ providerId: PROVIDER, modelId: MODEL, config: { properties: { contextWindow, supportsJsonSchemaOutput: true } } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: PROVIDER, modelId: MODEL },
    },
  }));
}

export function cli(env, cwd, args, deadlineSeconds = 900) {
  return new Promise((ok) => {
    const started = Date.now();
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    owned.add(child);
    child.once("exit", () => owned.delete(child));
    const timer = setTimeout(() => child.kill("SIGTERM"), deadlineSeconds * 1000);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {}
      ok({ args, code, signal, wallMs: Date.now() - started, stdout: stdout.slice(-20_000), stderr: stderr.slice(-6000), json });
    });
  });
}
