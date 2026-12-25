// Architecture model patches through the REAL native engine process, its control channel and its
// loopback HTTP API (specs/orvlet-engine-architecture-model-patches.md, "Record"). Opt-in: needs a
// built engine and instruction-tuned chat models already on this Mac. Nothing is downloaded.
// Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> and/or ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS=<dir>[:<dir>] \
//   [ORVLET_ENGINE_TEST_REQUIRE_PATCH_EFFECT=1] [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] [ORVLET_ENGINE_TEST_RECEIPT=<file.json>] \
//   node --import tsx --test tests/orvlet-engine-architecture-patch-process-row685.test.ts
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { orvletEngineMonitorSnapshotSchema, orvletEngineParsersSchema } from "../packages/shared/src/orvlet-engine-monitor.ts";
import { parserRows } from "../packages/ui/src/settings/model-library/engineCacheShared.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const folders = (process.env.ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS ?? "").split(":").filter((path) => path !== "");
const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const receiptPath = process.env.ORVLET_ENGINE_TEST_RECEIPT;
const TOKEN = "e7".repeat(32);
const MAX_TOKENS = 96;
const skip =
  !home && folders.length === 0
    ? "set ORVLET_ENGINE_TEST_MODEL_HOME and/or ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS"
    : !existsSync(binary)
      ? `no engine binary at ${binary}`
      : false;

/** The pinned table (specs/orvlet-engine-architecture-model-patches.md, "Supported compatibility patches"). */
const PINNED: Record<string, string> = {
  qwen2: "<|im_end|>",
  qwen3: "<|im_end|>",
  qwen3_moe: "<|im_end|>",
  qwen3_5: "<|im_end|>",
  gemma3: "<end_of_turn>",
  gemma3n: "<end_of_turn>",
  gemma4: "<turn|>",
  phi3: "<|end|>",
};
const NEXT_TURN = ["<|im_start|>", "<|start_header_id|>", "<start_of_turn>", "<|user|>", "<|assistant|>"];

/** Original text written for this test; the earlier turns show the chat format. */
const MESSAGES = [
  { role: "system", content: "You are a helpful assistant. Answer in one short sentence." },
  { role: "user", content: "What is the largest planet in the solar system?" },
  { role: "assistant", content: "The largest planet in the solar system is Jupiter." },
  { role: "user", content: "At what temperature does water boil at sea level, in Celsius?" },
  { role: "assistant", content: "Water boils at 100 degrees Celsius at sea level." },
  { role: "user", content: "What is the capital of France?" },
];

const requirePatchEffect = process.env.ORVLET_ENGINE_TEST_REQUIRE_PATCH_EFFECT === "1";

/** True when the checkpoint's own end ids (config.json, generation_config.json) omit the marker's token id. */
function checkpointNeedsPatch(directory: string, marker: string): boolean {
  const read = (name: string): Record<string, unknown> => {
    try {
      return JSON.parse(readFileSync(join(directory, name), "utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const tokenizer = read("tokenizer.json") as { added_tokens?: { id: number; content: string }[] };
  const id = tokenizer.added_tokens?.find((token) => token.content === marker)?.id;
  if (id === undefined) return false;
  const ends = new Set<number>();
  for (const file of ["config.json", "generation_config.json"]) {
    const value = read(file).eos_token_id;
    for (const item of Array.isArray(value) ? value : [value]) if (typeof item === "number") ends.add(item);
  }
  return !ends.has(id);
}

interface Entry {
  id: string;
  kind?: string;
  format: string;
  path: string;
}
interface Completion {
  choices: { finish_reason: string; message: { content: string } }[];
  usage: { completion_tokens: number };
}

test("a real engine load applies, records and reports its architecture patch", { skip, timeout: 900_000 }, async () => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-patch-685-"));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: {
      home: home ?? join(state, "no-home"),
      libraryFolders: folders.map((path, index) => ({ id: `patch-${index}`, path })),
      stateDirectory: state,
      promptReuse: false,
      idleUnloadSeconds: 0,
    },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  const receipt: Record<string, unknown>[] = [];
  let needingPatch = 0;
  try {
    const listing = (await engine.request("listModels")) as Entry[];
    for (const entry of listing.filter((item) => (item.kind ?? "chat") === "chat" && item.format !== "gguf")) {
      let modelType: string | undefined;
      try {
        modelType = (JSON.parse(readFileSync(join(entry.path, "config.json"), "utf8")) as { model_type?: string }).model_type;
      } catch {
        continue;
      }
      const marker = modelType ? PINNED[modelType] : undefined;
      if (!modelType || !marker) continue;

      if (checkpointNeedsPatch(entry.path, marker)) needingPatch += 1;
      const started = performance.now();
      const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model: entry.id, messages: MESSAGES, temperature: 0, max_tokens: MAX_TOKENS }),
      });
      assert.equal(response.status, 200, entry.id);
      const completion = (await response.json()) as Completion;
      const answer = completion.choices[0]!.message.content;
      assert.equal(completion.choices[0]!.finish_reason, "stop", `${entry.id}: ${answer}`);
      assert.ok(completion.usage.completion_tokens < MAX_TOKENS, entry.id);
      assert.match(answer, /paris/i, entry.id);
      for (const text of [marker, ...NEXT_TURN]) assert.ok(!answer.includes(text), `${entry.id}: ${answer}`);

      // The record over loopback HTTP and over the control channel, through the shared schemas.
      const route = await fetch(`http://127.0.0.1:${engine.port}/orvlet/parsers`, { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(route.status, 200);
      const parsers = orvletEngineParsersSchema.parse(await route.json());
      assert.equal(parsers.loaded?.model, entry.id);
      assert.equal(parsers.loaded?.family, modelType);
      assert.deepEqual(parsers.loaded?.architecturePatch, { modelType, endTokens: [marker] });
      const monitor = orvletEngineMonitorSnapshotSchema.parse(await engine.request("monitor"));
      assert.deepEqual(monitor.parsers?.loaded?.architecturePatch, { modelType, endTokens: [marker] });
      const row = parserRows(monitor.parsers).find((item) => item.label === "Architecture patch");
      assert.equal(row?.value, `${modelType}: turns also end at ${marker}`);

      receipt.push({
        model: entry.id,
        path: entry.path,
        modelType,
        answer,
        finishReason: completion.choices[0]!.finish_reason,
        completionTokens: completion.usage.completion_tokens,
        seconds: Math.round((performance.now() - started) / 10) / 100,
        parsersRoute: parsers.loaded?.architecturePatch,
        monitorParsers: monitor.parsers?.loaded?.architecturePatch,
        enginePageRow: row,
      });
      await engine.request("unload", {}, { timeoutMs: 120_000 });
    }
    assert.ok(receipt.length > 0, "no chat model with a pinned architecture rule was found");
    if (requirePatchEffect) {
      assert.ok(needingPatch > 0, "ORVLET_ENGINE_TEST_REQUIRE_PATCH_EFFECT=1 but no loaded checkpoint omits its marker from its own end ids");
    }
    receipt.push({ checkpointsNeedingPatch: needingPatch });
  } finally {
    await engine.stop();
    if (receiptPath) await writeFile(receiptPath, `${JSON.stringify({ binary, models: receipt }, null, 2)}\n`);
    await rm(state, { recursive: true, force: true });
  }
});
