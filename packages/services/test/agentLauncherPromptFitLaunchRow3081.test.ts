// Row 3081: launch-time measurement with the model server's own token count, and the 128K Claude Code context.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentLauncherEngineAccess, type AgentLauncherEngineAccess } from "../src/agent-launchers/agentLauncherEngineAccess.js";
import { createAgentLauncherMeasureProxy } from "../src/agent-launchers/agentLauncherMeasureProxy.js";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";

const engine = (loaded: { id: string; contextTokens: number } | null, max: number | null, loads: Array<[string, number | undefined]>, fail = false): AgentLauncherEngineAccess =>
  ({
    state: async () => ({ status: { model: loaded } }),
    listModels: async () => [{ id: "m", kind: "chat", contextTokens: max }],
    load: async (model: string, context?: number) => { loads.push([model, context]); if (fail) throw new Error("not enough memory"); },
  }) as never;
const ctx = (access: AgentLauncherEngineAccess | undefined, input: { targetId: string; pinnedContext?: number }) =>
  createAgentLauncherEngineAccess(access, () => true).launchContext({ model: "m", ...input });

test("Claude Code launches with a 128K context when the model supports it and nothing smaller is pinned", async () => {
  const loads: Array<[string, number | undefined]> = [];
  assert.deepEqual(await ctx(engine({ id: "m", contextTokens: 32_768 }, 262_144, loads), { targetId: "claude-code" }), { contextTokens: 131_072, note: "Loaded m with a 131,072-token context for Claude Code." });
  assert.deepEqual(loads, [["m", 131_072]]);
  loads.length = 0;
  assert.deepEqual(await ctx(engine({ id: "m", contextTokens: 262_144 }, 262_144, loads), { targetId: "claude-code" }), { contextTokens: 262_144 }, "already holds more: untouched");
  assert.deepEqual(await ctx(engine({ id: "m", contextTokens: 8_192 }, 262_144, loads), { targetId: "claude-code", pinnedContext: 16_384 }), { contextTokens: 16_384, note: "Loaded m with a 16,384-token context for Claude Code." }, "a pinned smaller context is what loads, never more");
  loads.length = 0;
  assert.deepEqual(await ctx(engine({ id: "m", contextTokens: 8_192 }, 65_536, loads), { targetId: "claude-code" }), { contextTokens: 65_536, note: "Loaded m with a 65,536-token context for Claude Code." }, "a model with less than 128K gets its own maximum");
  loads.length = 0;
  assert.deepEqual(await ctx(engine({ id: "m", contextTokens: 8_192 }, 262_144, loads), { targetId: "codex" }), {}, "another agent leaves the Engine alone");
  assert.equal(loads.length, 0);
  assert.match((await ctx(engine(null, 262_144, loads, true), { targetId: "claude-code" })).note ?? "", /could not load a larger context \(not enough memory\)/u, "a failed load never blocks the launch");
  assert.deepEqual(await ctx(undefined, { targetId: "claude-code" }), {});
});

test("the first launch is measured through a transparent forwarder using the server's own prompt-token count", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-prompt-fit-launch-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const seen: Array<{ url: string; auth: string | undefined; body: string }> = [];
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ url: request.url ?? "", auth: request.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 4321, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const port = (upstream.address() as { port: number }).port;
  const measured: Array<{ characters: number; promptTokens: number | null }> = [];
  const proxy = await createAgentLauncherMeasureProxy({
    endpoint: { base: `http://127.0.0.1:${port}/v1`, origin: `http://127.0.0.1:${port}`, path: "/v1", protocol: "openai-chat" },
    onMeasured: (value) => measured.push(value),
  });
  t.after(() => proxy.close());
  const small = JSON.stringify({ model: "m", messages: [{ role: "user", content: "title" }] });
  const big = JSON.stringify({ model: "m", messages: [{ role: "system", content: "x".repeat(5000) }] });
  for (const body of [small, big]) {
    const answer = await fetch(`${proxy.endpoint.base}/chat/completions`, { method: "POST", headers: { authorization: "Bearer agent-key", "content-type": "application/json" }, body });
    assert.equal(answer.status, 200);
    assert.equal(((await answer.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content, "ok", "the agent receives the server's answer unchanged");
  }
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.auth, "Bearer agent-key", "headers pass through untouched");
  assert.equal(seen[1]?.body, big, "the body passes through untouched");
  const models = await fetch(`${proxy.endpoint.base}/models`);
  assert.equal(models.status, 200, "other routes are forwarded too (a real agent uses more than the check routes)");
  assert.equal(measured.at(-1)?.characters, big.length, "the largest startup request is the measurement");
  assert.equal(measured.at(-1)?.promptTokens, 4321);

  // Through the service: first launch of an installed agent version records a model-counted measurement.
  const bin = join(home, "bin");
  await (await import("node:fs/promises")).mkdir(bin);
  await writeFile(join(bin, "pi"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "WARNING: could not create PATH aliases"; echo "pi 9.9.9"; fi\n');
  await chmod(join(bin, "pi"), 0o755);
  const service = createAgentLauncherService({ env: () => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin` }), stateDir: join(home, "state") });
  t.after(() => service.disposeAll());
  const request = { targetId: "pi" as const, endpoint: { baseUrl: `http://127.0.0.1:${port}/v1`, protocol: "openai-chat" as const }, model: "m" };
  const prepared = await service.prepareLaunch({ request, cwd: home });
  assert.equal(prepared.measuringPromptFit, true, "an unmeasured agent version is measured on its first launch");
  const launch = service.takeLaunch(prepared.launchId)!;
  // The launched agent talks to the forwarder: its endpoint is in the Orvlet harness folder config Pi reads.
  const configText = await readFile(join(launch.env.PI_CODING_AGENT_DIR ?? "", "models.json"), "utf8").catch(() => "");
  const forwarded = /127\.0\.0\.1:(\d+)\/v1/u.exec(`${configText} ${Object.values(launch.env).join(" ")} ${launch.args.join(" ")}`)?.[1];
  if (forwarded) {
    assert.notEqual(forwarded, String(port), "the agent is pointed at the forwarder, not directly at the server");
    await fetch(`http://127.0.0.1:${forwarded}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: big });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const listed = await service.list();
    const pi = listed.targets.find((target) => target.id === "pi");
    assert.equal(pi?.promptMeasurement?.source, "model-tokenizer");
    assert.equal(pi?.promptMeasurement?.tokens, 4321);
    assert.equal(pi?.promptMeasurement?.agentVersion, "pi 9.9.9", "a warning printed before the version is not taken for it");
    launch.onExit(0);
    const second = await service.prepareLaunch({ request, cwd: home });
    assert.equal(second.measuringPromptFit, undefined, "a version measured by the model's tokenizer is not measured again");
  } else {
    assert.fail(`could not find the forwarder address in the launch (${configText.slice(0, 200)})`);
  }
});
