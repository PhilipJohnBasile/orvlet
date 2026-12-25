// Ledger row 2194: Pi and OpenCode configs for Flint carry the engine's context and a generation budget inside it.
import assert from "node:assert/strict";
import test from "node:test";
import { flintClientLimits } from "@orvlet/shared/agent-launchers";
import { renderAgentLauncherSetup } from "../src/agent-launchers/agentLauncherConfigWriters.js";

const endpoint = { base: "http://127.0.0.1:11500/v1", origin: "http://127.0.0.1:11500", path: "/v1", protocol: "openai-chat" } as never;
const render = (format: "opencode-json" | "pi-json", context?: number, existing: string | null = null) =>
  JSON.parse(renderAgentLauncherSetup({ format, existing, endpoint, model: "flint", fileLabel: "cfg", ...(context ? { limits: flintClientLimits(context) } : {}) }));

test("limits follow the engine context and the 65,536 budget stays inside it", () => {
  assert.deepEqual(flintClientLimits(), { context: 262_144, output: 65_536 });
  assert.deepEqual(flintClientLimits(131_072), { context: 131_072, output: 65_536 });
  assert.deepEqual(flintClientLimits(32_768), { context: 32_768, output: 16_384 });
  assert.deepEqual(flintClientLimits(999_999), { context: 262_144, output: 65_536 });
  for (const c of [512, 4096, 65_536, 100_000, 262_144]) assert.ok(flintClientLimits(c).output <= flintClientLimits(c).context);
});

test("a lowered engine context rewrites the OpenCode and Pi entries and keeps other settings", () => {
  const first = render("opencode-json", 262_144);
  assert.deepEqual(first.provider["orvlet-local"].models.flint.limit, { context: 262_144, output: 65_536 });
  const lowered = JSON.parse(renderAgentLauncherSetup({ format: "opencode-json", existing: JSON.stringify({ ...first, theme: "x" }), endpoint, model: "flint", fileLabel: "cfg", limits: flintClientLimits(65_536) }));
  assert.deepEqual(lowered.provider["orvlet-local"].models.flint.limit, { context: 65_536, output: 32_768 });
  assert.equal(lowered.theme, "x");
  const pi = render("pi-json", 131_072);
  assert.deepEqual(pi.providers["orvlet-local"].models[0], { id: "flint", contextWindow: 131_072, maxTokens: 65_536 });
});

test("without limits the written entries are unchanged", () => {
  assert.deepEqual(render("pi-json").providers["orvlet-local"].models, [{ id: "flint" }]);
  assert.deepEqual(render("opencode-json").provider["orvlet-local"].models, { flint: { name: "flint" } });
});
