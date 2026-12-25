// Row 470: the built-in Engine launcher uses one target-scoped key and redacts it from Host output.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentLauncherSetupFormat, NormalizedAgentLauncherEndpoint } from "@orvlet/shared/agent-launchers";
import { createAgentLauncherService, type AgentLauncherEngineAccess } from "../src/agent-launchers/agentLauncherService.js";
import { renderAgentLauncherSetup } from "../src/agent-launchers/agentLauncherConfigWriters.js";

const key = `orvlet-agent-${"a".repeat(64)}`;
const gateway = "http://127.0.0.1:47840/v1";

test("each supported agent setup format stores the target key in its Orvlet provider entry", () => {
  const endpoint: NormalizedAgentLauncherEndpoint = {
    base: gateway,
    origin: "http://127.0.0.1:47840",
    path: "/v1",
    protocol: "openai-chat",
  };
  const output: Record<AgentLauncherSetupFormat, string> = {
    "codex-toml": renderAgentLauncherSetup({ format: "codex-toml", existing: null, endpoint: { ...endpoint, protocol: "openai-responses" }, model: "local-coder", fileLabel: "config.toml", apiKey: key }),
    "opencode-json": renderAgentLauncherSetup({ format: "opencode-json", existing: null, endpoint, model: "local-coder", fileLabel: "opencode.json", apiKey: key }),
    "pi-json": renderAgentLauncherSetup({ format: "pi-json", existing: null, endpoint, model: "local-coder", fileLabel: "models.json", apiKey: key }),
    "hermes-yaml": renderAgentLauncherSetup({ format: "hermes-yaml", existing: null, endpoint, model: "local-coder", fileLabel: "config.yaml", apiKey: key }),
  };
  assert.match(output["codex-toml"], new RegExp(`experimental_bearer_token = "${key}"`));
  assert.equal(JSON.parse(output["opencode-json"]).provider["orvlet-local"].options.apiKey, key);
  assert.equal(JSON.parse(output["pi-json"]).providers["orvlet-local"].apiKey, key);
  assert.match(output["hermes-yaml"], new RegExp(`api_key: ${key}`));
});

test("Engine setup and launch use the selected target key without returning it in launcher status", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-engine-row470-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const project = join(home, "project");
  await mkdir(bin, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(join(bin, "opencode"), `#!${process.execPath}\nconsole.log(process.env.OPENCODE_CONFIG_CONTENT ?? "");\nprocess.exit(1);\n`);
  await chmod(join(bin, "opencode"), 0o755);

  const revoked: string[] = [];
  let keys = [{ id: "ak_0123456789abcdef", targetId: "opencode", label: "OpenCode", createdAt: 42 }];
  const engine: AgentLauncherEngineAccess = {
    apiKeys: async () => ({ keys: [], port: { fixed: true, port: 47840 }, gateway: null }),
    agentLauncherKeys: async () => keys,
    agentLauncherKeyForLaunch: async (input) => {
      assert.deepEqual(input, { targetId: "opencode", model: "local-coder", protocol: "openai-chat" });
      return { baseUrl: gateway, key };
    },
    agentLauncherKeyForSetup: async (input) => {
      assert.deepEqual(input, { targetId: "opencode" });
      return { baseUrl: gateway, key };
    },
    agentLauncherKeyCopy: async (id) => {
      assert.equal(id, "ak_0123456789abcdef");
      return key;
    },
    agentLauncherKeyRevoke: async (id) => {
      revoked.push(id);
      keys = [];
    },
  };
  const service = createAgentLauncherService({
    env: () => ({ HOME: home, PATH: bin }),
    stateDir: join(home, "agent-launchers"),
    orvletEngine: engine,
    createId: () => "launch-row470",
    checkTimeoutMs: 5_000,
  });
  t.after(() => service.disposeAll());
  const request = {
    targetId: "opencode" as const,
    endpoint: { source: "orvlet-engine" as const, protocol: "openai-chat" as const },
    model: "local-coder",
  };

  const preview = await service.previewSetup({ request });
  assert.match(preview.after, /\[hidden Orvlet agent key\]/);
  assert.equal(preview.after.includes(key), false);
  const setup = await service.applySetup({ request, beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 });
  assert.equal(setup.endpointOrigin, "http://127.0.0.1:47840");
  const setupPath = join(home, ".config", "opencode", "opencode.json");
  const written = JSON.parse(await readFile(setupPath, "utf8")) as {
    provider: Record<string, { options: { apiKey: string } }>;
  };
  assert.equal(written.provider["orvlet-local"]?.options.apiKey, key);

  const prepared = await service.prepareLaunch({ request, cwd: project });
  assert.equal(prepared.env.OPENCODE_CONFIG_CONTENT?.includes(key), false);
  assert.equal(prepared.commandLine.includes(key), false);
  const launch = service.takeLaunch(prepared.launchId);
  assert.ok(launch);
  assert.equal(launch.env.OPENCODE_CONFIG_CONTENT?.includes(key), true, "the selected agent receives its own credential");

  const check = await service.check({ request });
  assert.equal(check.result, "failed");
  assert.equal(check.outputTail?.includes(key), false, "check output never records the raw key");
  assert.deepEqual((await service.list()).agentKeys, keys);
  assert.equal(await service.copyEngineAgentKey("ak_0123456789abcdef"), key, "Copy key is the sole explicit disclosure");

  await service.restoreSetup({ targetId: "opencode" });
  assert.deepEqual(revoked, ["ak_0123456789abcdef"]);
  await assert.rejects(readFile(setupPath), { code: "ENOENT" });
});

test("Engine setup preview requires a user-configured fixed gateway port", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-engine-port-row470-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const engine: AgentLauncherEngineAccess = {
    apiKeys: async () => ({ keys: [], port: { fixed: false, port: 47840 }, gateway: null }),
    agentLauncherKeys: async () => [],
    agentLauncherKeyForLaunch: async () => ({ baseUrl: gateway, key }),
    agentLauncherKeyForSetup: async () => ({ baseUrl: gateway, key }),
    agentLauncherKeyCopy: async () => key,
    agentLauncherKeyRevoke: async () => undefined,
  };
  const service = createAgentLauncherService({ env: () => ({ HOME: home, PATH: "" }), stateDir: join(home, "state"), orvletEngine: engine });
  t.after(() => service.disposeAll());
  await assert.rejects(
    service.previewSetup({ request: { targetId: "opencode", endpoint: { source: "orvlet-engine", protocol: "openai-chat" }, model: "local-coder" } }),
    /fixed Engine API-key gateway port/,
  );
});

test("Engine setup refuses a config file changed while its key is being resolved", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-engine-race-row470-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const setupPath = join(home, ".config", "opencode", "opencode.json");
  await mkdir(join(home, ".config", "opencode"), { recursive: true });
  const original = '{"provider":{"user-entry":{"name":"User provider"}}}\n';
  await writeFile(setupPath, original);
  const engine: AgentLauncherEngineAccess = {
    apiKeys: async () => ({ keys: [], port: { fixed: true, port: 47840 }, gateway: null }),
    agentLauncherKeys: async () => [],
    agentLauncherKeyForLaunch: async () => ({ baseUrl: gateway, key }),
    agentLauncherKeyForSetup: async () => {
      await writeFile(setupPath, '{"provider":{"changed-during-apply":true}}\\n');
      return { baseUrl: gateway, key };
    },
    agentLauncherKeyCopy: async () => key,
    agentLauncherKeyRevoke: async () => undefined,
  };
  const service = createAgentLauncherService({ env: () => ({ HOME: home, PATH: "" }), stateDir: join(home, "state"), orvletEngine: engine });
  t.after(() => service.disposeAll());
  const request = {
    targetId: "opencode" as const,
    endpoint: { source: "orvlet-engine" as const, protocol: "openai-chat" as const },
    model: "local-coder",
  };
  const preview = await service.previewSetup({ request });
  await assert.rejects(
    service.applySetup({ request, beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 }),
    /changed while applying the preview/,
  );
  assert.equal(await readFile(setupPath, "utf8"), '{"provider":{"changed-during-apply":true}}\\n');
});

test("Engine Check forwards only the selected target key and passes only with a nonce response", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-engine-check-row470-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "opencode");
  await writeFile(executable, `#!${process.execPath}
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const model = process.argv[process.argv.indexOf("--model") + 1].split("/").slice(1).join("/");
const prompt = process.argv.at(-1);
fetch(config.provider["orvlet-local"].options.baseURL + "/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer child-supplied-key" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }),
}).then(async (response) => { const result = await response.json(); console.log(result.choices[0].message.content); process.exit(response.ok ? 0 : 1); });
`);
  await chmod(executable, 0o755);
  let upstreamAuthorization: string | undefined;
  let upstreamModel: string | undefined;
  let upstreamPrompt = "";
  const upstream = createServer((request, response) => {
    upstreamAuthorization = request.headers.authorization;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as { model?: string; messages?: Array<{ content?: string }> };
      upstreamModel = parsed.model;
      upstreamPrompt = parsed.messages?.[0]?.content ?? "";
      const challenge = /ORVLET_CHECK_[0-9a-f]{32}/.exec(upstreamPrompt)?.[0] ?? "missing-challenge";
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: challenge } }] }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  t.after(() => new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())));
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const engine: AgentLauncherEngineAccess = {
    apiKeys: async () => ({ keys: [], port: { fixed: true, port: address.port }, gateway: { port: address.port, fallback: false } }),
    agentLauncherKeys: async () => [],
    agentLauncherKeyForLaunch: async (input) => {
      assert.deepEqual(input, { targetId: "opencode", model: "local-coder", protocol: "openai-chat" });
      return { baseUrl, key };
    },
    agentLauncherKeyForSetup: async () => ({ baseUrl, key }),
    agentLauncherKeyCopy: async () => key,
    agentLauncherKeyRevoke: async () => undefined,
  };
  const service = createAgentLauncherService({
    env: () => ({ HOME: home, PATH: bin }),
    stateDir: join(home, "state"),
    orvletEngine: engine,
    checkTimeoutMs: 5_000,
  });
  t.after(() => service.disposeAll());

  const result = await service.check({
    request: { targetId: "opencode", endpoint: { source: "orvlet-engine", protocol: "openai-chat" }, model: "local-coder" },
  });
  assert.equal(result.result, "passed");
  assert.equal(upstreamAuthorization, `Bearer ${key}`, "the proxy overwrites child-supplied credentials with the target key");
  assert.equal(upstreamModel, "local-coder");
  assert.match(upstreamPrompt, /ORVLET_CHECK_[0-9a-f]{32}/);
  assert.equal(JSON.stringify(result).includes(key), false);
});
