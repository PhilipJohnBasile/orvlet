// Ledger row 2194: Set up for a Flint model follows the Engine's loaded context.
import assert from "node:assert/strict";
import test from "node:test";
import { createAgentLauncherEngineAccess, type AgentLauncherEngineAccess } from "../src/agent-launchers/agentLauncherEngineAccess.js";

const engine = (model: { id: string; contextTokens: number } | null | undefined, fail = false): AgentLauncherEngineAccess =>
  ({ state: async () => { if (fail) throw new Error("engine stopped"); return { status: model === undefined ? undefined : { model } }; } }) as never;
const limits = (access: AgentLauncherEngineAccess | undefined, model: string) =>
  createAgentLauncherEngineAccess(access, () => true).limits(model);

test("a loaded Flint model's context sets the limits and the budget stays inside it", async () => {
  assert.deepEqual(await limits(engine({ id: "flint", contextTokens: 262_144 }), "flint"), { context: 262_144, output: 65_536 });
  assert.deepEqual(await limits(engine({ id: "flint", contextTokens: 131_072 }), "flint"), { context: 131_072, output: 65_536 });
  assert.deepEqual(await limits(engine({ id: "flint", contextTokens: 32_768 }), "flint"), { context: 32_768, output: 16_384 });
});

test("another model, an unloaded Flint, a stopped engine or no engine leave the config unchanged", async () => {
  assert.equal(await limits(engine({ id: "qwen", contextTokens: 32_768 }), "qwen"), undefined);
  assert.equal(await limits(engine({ id: "other", contextTokens: 32_768 }), "flint"), undefined);
  assert.equal(await limits(engine(null), "flint"), undefined);
  assert.equal(await limits(engine(undefined), "flint"), undefined);
  assert.equal(await limits(engine({ id: "flint", contextTokens: 1 }, true), "flint"), undefined);
  assert.equal(await limits(undefined, "flint"), undefined);
  assert.equal(await limits({} as never, "flint"), undefined);
});

test("Set up for a loaded Flint model writes the Engine's context and budget, and a lowered context rewrites them", async (t) => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createAgentLauncherService } = await import("../src/agent-launchers/agentLauncherService.js");
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-limits-row2194-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const key = `orvlet-agent-${"b".repeat(64)}`;
  const gateway = "http://127.0.0.1:47841/v1";
  let context = 262_144;
  const access: AgentLauncherEngineAccess = {
    apiKeys: async () => ({ keys: [], port: { fixed: true, port: 47841 }, gateway: null }),
    agentLauncherKeys: async () => [],
    agentLauncherKeyForLaunch: async () => ({ baseUrl: gateway, key }),
    agentLauncherKeyForSetup: async () => ({ baseUrl: gateway, key }),
    agentLauncherKeyCopy: async () => key,
    agentLauncherKeyRevoke: async () => undefined,
    state: async () => ({ status: { model: { id: "flint", contextTokens: context } } }),
  } as never;
  const service = createAgentLauncherService({ env: () => ({ HOME: home, PATH: "" }), stateDir: join(home, "state"), orvletEngine: access });
  t.after(() => service.disposeAll());
  const request = { targetId: "opencode" as const, endpoint: { source: "orvlet-engine" as const, protocol: "openai-chat" as const }, model: "flint" };
  const path = join(home, ".config", "opencode", "opencode.json");
  const limit = async () => (JSON.parse(await readFile(path, "utf8")) as { provider: Record<string, { models: Record<string, { limit?: unknown }> }> })
    .provider["orvlet-local"]?.models.flint?.limit;

  let preview = await service.previewSetup({ request });
  assert.match(preview.after, /"context": 262144/u);
  await service.applySetup({ request, beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 });
  assert.deepEqual(await limit(), { context: 262_144, output: 65_536 });

  context = 32_768;
  preview = await service.previewSetup({ request });
  await service.applySetup({ request, beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 });
  assert.deepEqual(await limit(), { context: 32_768, output: 16_384 });
});

test("Orvlet's own model description gives a Flint model a budget inside the loaded context", async () => {
  const { discoveredModelFromEngine } = await import("../src/model-provider/orvletEnginePort.js");
  const flint = { id: "RecursiveSI/flint-int4", name: "Flint", format: "mlx", kind: "chat", contextTokens: 262_144, sizeBytes: 1 } as never;
  const wide = discoveredModelFromEngine(flint, { id: "RecursiveSI/flint-int4", contextTokens: 262_144 });
  assert.deepEqual([wide.contextWindow, wide.maxOutputTokens], [262_144, 65_536]);
  const narrow = discoveredModelFromEngine(flint, { id: "RecursiveSI/flint-int4", contextTokens: 32_768 });
  assert.deepEqual([narrow.contextWindow, narrow.maxOutputTokens], [32_768, 16_384]);
  const other = discoveredModelFromEngine({ ...(flint as object), id: "qwen", name: "Qwen" } as never, { id: "qwen", contextTokens: 32_768 });
  assert.equal(other.maxOutputTokens, undefined);
});
