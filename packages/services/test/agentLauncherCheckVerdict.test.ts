// Regression for the agent launcher's Check verdict: a CLI startup message is not evidence that
// the selected endpoint returned the check prompt.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";

async function checkWithFakeAgent(t: test.TestContext, body: string) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-check-verdict-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "opencode");
  await writeFile(executable, `#!${process.execPath}\n${body}\n`);
  await chmod(executable, 0o755);

  const service = createAgentLauncherService({
    env: () => ({ HOME: home, PATH: bin }),
    stateDir: join(home, "state"),
    checkTimeoutMs: 2_000,
  });
  const result = await service.check({
    request: {
      targetId: "opencode",
      endpoint: { baseUrl: "http://127.0.0.1:9/v1", protocol: "openai-chat" },
      model: "smoke-model",
    },
  });
  return result;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

test("Check does not pass on a CLI readiness banner without an endpoint response", async (t) => {
  const result = await checkWithFakeAgent(t, `process.stderr.write("OpenCode is READY\\n");`);

  assert.equal(result.exitCode, 0);
  assert.equal(result.result, "failed");
  assert.match(result.outputTail ?? "", /OpenCode is READY/);
});

test("Check does not pass when a CLI merely echoes its random prompt without an endpoint response", async (t) => {
  const result = await checkWithFakeAgent(t, `process.stdout.write(process.argv.at(-1) + "\\n");`);

  assert.equal(result.exitCode, 0);
  assert.equal(result.result, "failed");
});

test("Engine Check does not expose its target key to the agent process", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-check-engine-key-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "opencode");
  const engineKey = `orvlet-agent-${"b".repeat(64)}`;
  await writeFile(
    executable,
    `#!${process.execPath}\n` +
      `const config = process.env.OPENCODE_CONFIG_CONTENT ?? "";\n` +
      `process.stdout.write(JSON.stringify({ engineKeyVisible: config.includes(${JSON.stringify(engineKey)}) }) + "\\n");\n`,
  );
  await chmod(executable, 0o755);

  const service = createAgentLauncherService({
    env: () => ({ HOME: home, PATH: bin }),
    stateDir: join(home, "state"),
    checkTimeoutMs: 2_000,
    orvletEngine: {
      apiKeys: async () => { throw new Error("not needed for this check"); },
      agentLauncherKeys: async () => [],
      agentLauncherKeyForLaunch: async () => ({ baseUrl: "http://127.0.0.1:18080/v1", key: engineKey }),
      agentLauncherKeyForSetup: async () => ({ baseUrl: "http://127.0.0.1:18080/v1", key: engineKey }),
      agentLauncherKeyCopy: async () => engineKey,
      agentLauncherKeyRevoke: async () => undefined,
    },
  });
  const result = await service.check({
    request: { targetId: "opencode", endpoint: { source: "orvlet-engine", protocol: "openai-chat" }, model: "smoke-model" },
  });

  assert.equal(result.result, "failed", "the fake agent makes no inference request");
  assert.match(result.outputTail ?? "", /"engineKeyVisible":false/);
  assert.ok(!result.outputTail?.includes(engineKey));
});

test("Check requires an exact challenge line while ignoring ANSI color", async (t) => {
  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const challenge = /ORVLET_CHECK_[0-9a-f]{32}/.exec(body)?.[0] ?? "missing-challenge";
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: challenge } }] }));
    });
  });
  const port = await listen(server);
  t.after(() => close(server));

  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-check-exact-output-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const executable = join(bin, "opencode");
  await writeFile(
    executable,
    `#!${process.execPath}\n(async () => {\n` +
      `const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);\n` +
      `const provider = Object.values(config.provider)[0];\n` +
      `const prompt = process.argv.at(-1);\n` +
      `const response = await fetch(provider.options.baseURL + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "smoke-model", messages: [{ role: "user", content: prompt }] }) });\n` +
      `const result = await response.json();\n` +
      `const text = result.choices[0].message.content;\n` +
      `const output = require("node:fs").existsSync(process.env.HOME + "/ansi-line") ? "\\x1b[32m" + text + "\\x1b[0m\\n" : "agent says: " + text + " done\\n";\n` +
      `process.stdout.write(output);\n` +
      `})().catch((error) => { process.stderr.write(String(error)); process.exitCode = 1; });\n`,
  );
  await chmod(executable, 0o755);

  const service = createAgentLauncherService({
    env: () => ({ HOME: home, PATH: bin }),
    stateDir: join(home, "state"),
    checkTimeoutMs: 2_000,
  });
  const result = await service.check({
    request: {
      targetId: "opencode",
      endpoint: { baseUrl: `http://127.0.0.1:${port}/v1`, protocol: "openai-chat" },
      model: "smoke-model",
    },
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.result, "failed", "the challenge must be the complete output line");
  assert.match(result.outputTail ?? "", /agent says: ORVLET_CHECK_[0-9a-f]{32} done/);

  await writeFile(join(home, "ansi-line"), "");
  const ansiResult = await service.check({
    request: {
      targetId: "opencode",
      endpoint: { baseUrl: `http://127.0.0.1:${port}/v1`, protocol: "openai-chat" },
      model: "smoke-model",
    },
  });
  assert.equal(ansiResult.result, "passed", "a challenge on its own line remains valid with ANSI color codes");
});
