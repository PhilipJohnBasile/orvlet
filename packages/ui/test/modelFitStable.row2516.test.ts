// Row 2516: a model's fit rating for this Mac is stable across engine status polls (specs/model-fit-stable.md).
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared";
import { rankModelCompatibility } from "../src/settings/model-library/compatibilityRankingShared.js";

const GIB = 1024 ** 3;
const model = {
  id: "m", name: "m", source: "orvlet", format: "mlx", path: "/models/m", sizeBytes: 2 * GIB, kind: "chat",
  readiness: "MLX text model.", contextTokens: 8192, capabilities: ["text"], layers: 28, kvHeads: 8, headSize: 128,
  license: { id: "apache-2.0", name: "Apache 2.0", category: "permissive", requiresAcceptance: false, summary: "x" },
} as unknown as OrvletEngineModel;
const poll = (generation: number, uptime: number) =>
  ({ process: "running", generation, status: { memory: { budgetBytes: 12 * GIB }, uptime } }) as unknown as OrvletEngineSupervisorState;

test("polling the engine does not change any rating", () => {
  const rank = (engine: OrvletEngineSupervisorState) =>
    rankModelCompatibility(
      { local: [model], library: [model] },
      { task: "text-generation", format: "any", context: { tokens: 8192 } as never, totalMemoryBytes: 16 * GIB, hardware: { platform: "darwin", architecture: "arm64" }, engine },
    );
  const first = JSON.stringify(rank(poll(1, 10)));
  for (let i = 2; i < 8; i += 1) assert.equal(JSON.stringify(rank(poll(i, i * 5000))), first);
});
