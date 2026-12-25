import assert from "node:assert/strict";
import test from "node:test";
import { classifyDiscovery, isNewerVersion, registryVersionFor, shouldCheckProvider, type ProviderHealthEntry } from "../src/lib/providerHealth.js";
import { checkProviders, healthTargets } from "../src/lib/providerHealthRunner.js";

const providers = [
  { providerId: "local", providerName: "Ollama", enabled: true, effectiveConfig: { api: { baseUrl: "http://127.0.0.1:11434/v1" } } },
  { providerId: "cloud", providerName: "Cloud", enabled: true, effectiveConfig: { api: { baseUrl: "https://api.example.com/v1" } } },
  { providerId: "off", providerName: "Off", enabled: false, effectiveConfig: { api: { baseUrl: "http://localhost:1/v1" } } },
];

test("interval checks only local providers unless cloud is opted in; manual checks every enabled provider; disabled never", () => {
  const targets = healthTargets(providers);
  assert.deepEqual(targets.map((t) => t.local), [true, false, true]);
  assert.deepEqual(targets.filter((t) => shouldCheckProvider(t, "interval", false)).map((t) => t.providerId), ["local"]);
  assert.deepEqual(targets.filter((t) => shouldCheckProvider(t, "interval", true)).map((t) => t.providerId), ["local", "cloud"]);
  assert.deepEqual(targets.filter((t) => shouldCheckProvider(t, "manual", false)).map((t) => t.providerId), ["local", "cloud"]);
});

test("each check is one request and one record, never retried", async () => {
  const calls: string[] = [];
  const recorded: ProviderHealthEntry[] = [];
  const service = {
    async discoverModels(id: string) {
      calls.push(id);
      return id === "local" ? ({ ok: false, error: { code: "unreachable", message: "connection refused" } } as const) : ({ ok: true, models: [{ kind: "chat" }, { kind: "chat" }] } as const);
    },
  };
  const checked = await checkProviders({ service, targets: healthTargets(providers), origin: "manual", cloudChecks: false, record: (e) => recorded.push(e), now: () => 1 });
  assert.equal(checked, 2);
  assert.deepEqual(calls, ["local", "cloud"]);
  assert.deepEqual(recorded.map((e) => [e.providerId, e.state, e.fix]), [["local", "unreachable", "start-runtime"], ["cloud", "ok", "none"]]);
});

test("answers read as state, reason and fix", () => {
  assert.equal(classifyDiscovery({ ok: false, error: { code: "unauthorized", message: "HTTP 401" } }, false).fix, "add-key");
  assert.equal(classifyDiscovery({ ok: false, error: { code: "unreachable", message: "x" } }, false).fix, "open-settings");
  assert.equal(classifyDiscovery({ ok: false, error: { code: "provider-incomplete", message: "Set the base URL" } }, true).state, "incomplete");
  assert.equal(classifyDiscovery({ ok: true, models: [{}] }, true).reason, "Reachable, 1 model listed.");
});

test("a thrown check is recorded as failed", async () => {
  const recorded: ProviderHealthEntry[] = [];
  await checkProviders({ service: { discoverModels: async () => { throw new Error("boom"); } }, targets: healthTargets(providers.slice(0, 1)), origin: "banner", cloudChecks: false, record: (e) => recorded.push(e) });
  assert.deepEqual([recorded[0]!.state, recorded[0]!.reason], ["failed", "boom"]);
});

test("update notice needs both versions to parse and the registry's to be newer", () => {
  assert.equal(isNewerVersion("claude 2.1.319 (Claude Code)", "2.1.320"), true);
  assert.equal(isNewerVersion("2.1.319", "2.1.319"), false);
  assert.equal(isNewerVersion("2.2.0", "2.1.999"), false);
  assert.equal(isNewerVersion("unknown", "2.1.0"), false);
  assert.equal(isNewerVersion("1.0.0", undefined), false);
});

test("registry ids: Claude Code and Codex match their ACP adapters only while they run through them; other ids match directly", () => {
  const registry = [{ id: "claude-acp", version: "0.101.1" }, { id: "codex-acp", version: "2.6.0" }, { id: "cursor", version: "2026.11.05" }];
  assert.equal(registryVersionFor({ id: "claude-code", protocol: "acp" }, registry), "0.101.1");
  assert.equal(registryVersionFor({ id: "codex", protocol: "acp" }, registry), "2.6.0");
  assert.equal(registryVersionFor({ id: "claude-code", protocol: "claude-stream-json" }, registry), undefined, "the CLI's version is not the adapter's");
  assert.equal(registryVersionFor({ id: "codex", protocol: "codex-app-server" }, registry), undefined);
  assert.equal(isNewerVersion("codex-cli 0.167.0", registryVersionFor({ id: "codex", protocol: "codex-app-server" }, registry)), false, "no false notice for a CLI newer in its own numbering");
  assert.equal(isNewerVersion("0.100.0", registryVersionFor({ id: "claude-code", protocol: "acp" }, registry)), true);
  assert.equal(registryVersionFor({ id: "cursor", protocol: "acp" }, registry), "2026.11.05");
});
