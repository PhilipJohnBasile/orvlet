// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-reset-cache.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after changes).
// `/reset-cache` (specs/provider-neutral-models.md) through the real protocol agent, a fake desktop
// Host and a scripted model on 127.0.0.1 in an isolated home. The provider uses the mlx-serve
// template, which declares `prompt_cache_key`: turns share one key, `/reset-cache` makes no model
// request, and the next turn carries the whole conversation under a different key. A provider
// without a key mode gets the "nothing to reset" reply and keeps sending no key.
import assert from "node:assert/strict";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, startProtocolAgent, startScriptedModel, requestText, type ProtocolAgentHarness } from "./v4-host-harness.ts";

function token(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

async function session(harness: ProtocolAgentHarness): Promise<string> {
  const created = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "build" },
  });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

async function ask(harness: ProtocolAgentHarness, sessionId: string, name: string): Promise<void> {
  const sent = await harness.host.command("sendText", sessionId, { text: `Question [[${name}]]` });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, `Answer ${name}`);
}

async function resetCache(harness: ProtocolAgentHarness, sessionId: string, reply: RegExp): Promise<void> {
  const sent = await harness.host.command("sendText", sessionId, { text: "/reset-cache" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitFor(
    () =>
      harness.host
        .rows(sessionId)
        .some((row) => reply.test(JSON.stringify((row as { marker?: unknown }).marker ?? ""))) &&
      harness.host.control(sessionId)?.phase !== "running",
    20_000,
    "the /reset-cache notice",
  );
}

test("/reset-cache gives the task a new prompt cache key and keeps the transcript", { timeout: 90_000 }, async () => {
  const harness = await startProtocolAgent((body) => ({ text: `Answer ${token(body)}` }), { templateId: "mlx-serve" });
  try {
    const sessionId = await session(harness);
    await ask(harness, sessionId, "ONE");
    await ask(harness, sessionId, "TWO");
    const keys = harness.model.turnRequests.map((body) => body.prompt_cache_key);
    assert.equal(typeof keys[0], "string", JSON.stringify(keys));
    assert.match(String(keys[0]), /^orvlet-[0-9a-f]{32}$/u);
    assert.equal(keys[1], keys[0], "one key per session");

    const before = harness.model.requests.length;
    await resetCache(harness, sessionId, /Started a fresh provider cache/u);
    assert.equal(harness.model.requests.length, before, "no model request for /reset-cache");

    await ask(harness, sessionId, "THREE");
    const last = harness.model.turnRequests.at(-1)!;
    assert.match(String(last.prompt_cache_key), /^orvlet-[0-9a-f]{32}$/u);
    assert.notEqual(last.prompt_cache_key, keys[0], "a new key after /reset-cache");
    const sent = requestText(last);
    for (const earlier of ["ONE", "Answer ONE", "TWO", "Answer TWO"]) assert.match(sent, new RegExp(earlier, "u"));
    assert.doesNotMatch(sent, /reset-cache/u, "the command itself is not model context");
  } finally {
    await harness.close();
  }
});

test("a provider without a cache key mode has nothing to reset", { timeout: 60_000 }, async () => {
  const harness = await startProtocolAgent((body) => ({ text: `Answer ${token(body)}` }));
  try {
    const sessionId = await session(harness);
    await ask(harness, sessionId, "PLAIN");
    await resetCache(harness, sessionId, /nothing to reset/u);
    await ask(harness, sessionId, "AFTER");
    assert.ok(harness.model.turnRequests.every((body) => body.prompt_cache_key === undefined));
  } finally {
    await harness.close();
  }
});

test("a reopened task keeps the key /reset-cache gave it", { timeout: 90_000 }, async () => {
  const model = await startScriptedModel((body) => ({ text: `Answer ${token(body)}` }));
  const home = await createAcpHome(model.port, undefined, { templateId: "mlx-serve" });
  const start = () => {
    const host = new FakeHost();
    const agent = runOrvletProtocolAgent({
      cwd: home.workspace,
      env: home.env,
      input: host.input,
      output: host.output,
      presentationSurface: "desktop",
      version: "test",
    });
    return { host, agent };
  };
  const first = start();
  let sessionId = "";
  try {
    const created = await first.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    sessionId = (created.result as { sessionId: string }).sessionId;
    await first.host.subscribe(sessionId);
    const ask = async (host: FakeHost, name: string) => {
      const sent = await host.command("sendText", sessionId, { text: `Question [[${name}]]` });
      assert.equal(sent.status, "accepted", JSON.stringify(sent));
      await host.waitForAnswer(sessionId, `Answer ${name}`);
    };
    await ask(first.host, "BEFORE");
    const original = model.turnRequests.at(-1)!.prompt_cache_key;
    const reset = await first.host.command("sendText", sessionId, { text: "/reset-cache" });
    assert.equal(reset.status, "accepted", JSON.stringify(reset));
    await first.host.waitFor(
      () => JSON.stringify(first.host.rows(sessionId)).includes("Started a fresh provider cache") && first.host.control(sessionId)?.phase !== "running",
      20_000,
      "the /reset-cache notice",
    );
    await ask(first.host, "AFTERRESET");
    const rotated = model.turnRequests.at(-1)!.prompt_cache_key;
    assert.notEqual(rotated, original);
    first.host.input.end();
    await first.agent.catch(() => undefined);

    // A new agent process opens the stored task: the rotated key is restored, not the original.
    const second = start();
    try {
      await second.host.subscribe(sessionId);
      await ask(second.host, "REOPENED");
      assert.equal(model.turnRequests.at(-1)!.prompt_cache_key, rotated);
      assert.match(requestText(model.turnRequests.at(-1)!), /BEFORE[\s\S]*AFTERRESET/u, "the transcript came back with it");
    } finally {
      second.host.input.end();
      await second.agent.catch(() => undefined);
    }
  } finally {
    await model.close();
    await home.cleanup();
  }
});
