import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import type { OrvletEngineApiRunning } from "@orvlet/shared/orvlet-engine-api";
import { engineApiModels, engineApiOperations, engineApiRequest, engineApiSnippet } from "../src/settings/engine-api/engineApiSnippets.js";

const view: OrvletEngineApiRunning = { process: "running", epoch: "00000000-0000-4000-8000-000000000001", generation: 1,
  origin: "http://127.0.0.1:43123", version: "test", protocols: ["openai", "anthropic", "ollama"], health: true,
  capabilities: ["openai-chat", "anthropic-messages", "embeddings"], models: [
    { id: "chat/alias", alias_of: "chat/base", capabilities: ["chat"], format: "gguf", loaded: true },
    { id: "encoder", capabilities: ["embeddings"] }, { id: "speech", capabilities: ["speech"] },
  ] };

test("model capabilities and protocol support determine available requests and preserve aliases", () => {
  assert.deepEqual(engineApiModels(view, "chat").map((m) => m.id), ["chat/alias"]);
  assert.deepEqual(engineApiModels(view, "embeddings").map((m) => m.id), ["encoder"]);
  assert.deepEqual(engineApiOperations(view, "anthropic"), ["chat", "models", "health"]);
  assert.deepEqual(engineApiOperations({ ...view, protocols: ["openai"], models: view.models.slice(0, 1) }, "ollama"), []);
  assert.deepEqual(engineApiOperations({ ...view, models: view.models.slice(0, 1) }, "openai"), ["chat", "models", "health"]);
  assert.throws(() => engineApiRequest(view, "openai", "chat", "encoder"), /no longer available/);
  assert.throws(() => engineApiRequest(view, "anthropic", "embeddings", "encoder"), /not available/);
  const long = "x".repeat(257);
  assert.throws(() => engineApiRequest({ ...view, models: [{ id: long, capabilities: ["embeddings"] }] }, "openai", "embeddings", long), /256-byte/);
  const paths = { openai: "/v1/chat/completions", anthropic: "/v1/messages", ollama: "/api/chat" } as const;
  for (const wire of view.protocols) {
    const request = engineApiRequest(view, wire, "chat", "chat/alias");
    assert.equal(request.url, view.origin + paths[wire]); assert.equal(request.body?.model, "chat/alias");
    assert.equal(request.body && "stream" in request.body && request.body.stream, false);
  }
  assert.equal(engineApiRequest(view, "ollama", "embeddings", "encoder").url, view.origin + "/api/embed");
  assert.equal(engineApiRequest(view, "openai", "models").method, "GET");
  const cold = { ...view, models: view.models.map((model) => ({ ...model, loaded: false })) };
  assert.deepEqual(engineApiModels(cold, "chat", "ollama"), []);
  assert.equal(engineApiOperations(cold, "ollama").includes("chat"), false);
  assert.throws(() => engineApiRequest(cold, "ollama", "chat", "chat/alias"), /not available/);
  assert.equal(engineApiRequest(cold, "openai", "chat", "chat/alias").body?.model, "chat/alias");
});

test("cURL shell parser preserves hostile model IDs as data without executing substitutions", () => {
  const id = ("alias'$(printf CORRUPTED >&2)`printf CORRUPTED >&2`\nsecond line " + String.fromCodePoint(0x96ea));
  const snapshot = { ...view, models: [{ id, capabilities: ["chat"], loaded: true }] };
  for (const wire of view.protocols) {
    const snippet = engineApiSnippet(snapshot, wire, "chat", id, "curl");
    assert.ok(snippet.includes("ORVLET_API_KEY")); assert.equal(snippet.includes("a".repeat(64)), false);
    const parsed = spawnSync("/bin/sh", ["-c", `curl() { printf '%s\\0' "$@"; }\n${snippet}`], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin", ORVLET_API_KEY: "fixture-placeholder-not-a-secret" }, timeout: 5_000,
    });
    assert.equal(parsed.status, 0, parsed.stderr); assert.equal(parsed.stderr, "");
    const args = parsed.stdout.split("\0");
    assert.deepEqual(JSON.parse(args[args.indexOf("--data-binary") + 1]!), engineApiRequest(snapshot, wire, "chat", id).body);
    assert.ok(args.includes(wire === "anthropic" ? "x-api-key: fixture-placeholder-not-a-secret" : "Authorization: Bearer fixture-placeholder-not-a-secret"));
  }
});

test("fetch examples compile and preserve literal bodies and auth with no executed model content", async () => {
  const id = ("alias'\"; throw new Error('INJECTION'); //\n${process.exit()} " + String.fromCodePoint(0x96ea));
  const snapshot = { ...view, models: [{ id, capabilities: ["chat"], loaded: true }] };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  for (const wire of view.protocols) {
    let received: { url: string; init: RequestInit } | undefined;
    const run = new AsyncFunction("process", "fetch", "console", engineApiSnippet(snapshot, wire, "chat", id, "fetch"));
    await run({ env: { ORVLET_API_KEY: "placeholder" } }, async (url: string, init: RequestInit) => {
      received = { url, init }; return Response.json({ ok: true });
    }, { log() {} });
    assert.equal(received?.url, engineApiRequest(snapshot, wire, "chat", id).url);
    assert.deepEqual(JSON.parse(String(received?.init.body)), engineApiRequest(snapshot, wire, "chat", id).body);
    const headers = new Headers(received?.init.headers);
    assert.equal(headers.get(wire === "anthropic" ? "x-api-key" : "Authorization"), wire === "anthropic" ? "placeholder" : "Bearer placeholder");
    await assert.rejects(run({ env: {} }, () => assert.fail("must not fetch without key"), { log() {} }), /Set ORVLET_API_KEY/);
  }
});
