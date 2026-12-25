// Opt-in on Apple Silicon. Point ORVLET_ENGINE_TEST_BINARY at the engine under test and
// ORVLET_QWEN38_TEST_LIBRARY at a library root containing mlx-community--Qwen3.8-27B-4bit.
import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { orvletContextAdmissionResultSchema } from "../packages/shared/src/orvlet-engine.ts";
import { engineModels, liveModelHome, startLiveEngine, type LiveEngine } from "./support/engineLiveHarness.ts";

const binary = process.env.ORVLET_ENGINE_TEST_BINARY;
const library = process.env.ORVLET_QWEN38_TEST_LIBRARY;
const folderId = "my-models";
const model = `library/${folderId}/mlx-community--Qwen3.8-27B-4bit`;

function admitContext(engine: LiveEngine) {
  return fetch(new URL("/orvlet/context/admit", engine.baseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json" },
    body: JSON.stringify({ model, requiredContextTokens: 4_096 }),
    signal: AbortSignal.timeout(30_000),
  });
}

test("restoring the original symlinked library root recovers the saved Qwen model and context", {
  skip: process.platform !== "darwin" || process.arch !== "arm64" || !binary || !library,
}, async () => {
  assert.ok(binary && library);
  const fixture = await liveModelHome([]);
  let engine: LiveEngine | undefined;
  try {
    const link = join(fixture.home, "library-link");
    await symlink(library, link, "dir");
    const dataRoot = join(fixture.home, ".orvlet");
    const options = buildOrvletEngineOptions({ orvletModelLibraryFolders: [], orvletEngineDraftHeadSelfTraining: false }, dataRoot, fixture.home);
    engine = await startLiveEngine(binary, fixture.home, options);
    assert.ok(!(await engineModels(engine)).some((entry) => entry.id === model));
    await assert.rejects(engine.process.request("load", { model }), {
      message: `No model named '${model}' was found on this Mac. Refresh the model list.`,
    });
    const missing = await admitContext(engine);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "model_not_found");

    const configure = engine.process.requestTracked?.("configure", {
      options: { ...options, libraryFolders: [{ id: folderId, path: link }] },
    });
    assert.ok(configure, "the Engine supports tracked configuration");
    const configured = await configure.response as { state: string; configureRequestId: string };
    assert.equal(configured.state, "completed");
    assert.equal(configured.configureRequestId, configure.id);
    await engine.process.request("ackConfigureOutcome", { configureRequestId: configure.id });
    assert.ok((await engineModels(engine)).some((entry) => entry.id === model && entry.kind === "chat" && entry.format === "mlx"));
    await engine.process.request("load", { model, contextTokens: 8_192 }, { timeoutMs: 120_000 });
    const restored = await admitContext(engine);
    assert.equal(restored.status, 200);
    assert.deepEqual(orvletContextAdmissionResultSchema.parse(await restored.json()), {
      model,
      outcome: "unchanged",
      previousContextTokens: 8_192,
      contextTokens: 8_192,
      trainedContextTokens: 262_144,
    });
  } finally {
    try { await engine?.stop(); } finally { await fixture.dispose(); }
  }
});
