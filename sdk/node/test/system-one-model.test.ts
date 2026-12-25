// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { OrvletSystemOneClient, choice, noul, score } from "../src/index.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
test(
  "SDK drives the real native process for MLX and GGUF decisions",
  {
    skip: home ? false : "set ORVLET_ENGINE_TEST_MODEL_HOME to the existing cached-model home",
    timeout: 120_000,
  },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), "orvlet-system-one-sdk-"));
    t.after(() => rm(state, { recursive: true, force: true }));
    const token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: resolve("packages/desktop/native/orvlet-engine/.build/release/orvlet-engine"),
      token,
      engineOptions: {
        home: home!,
        stateDirectory: state,
        promptReuse: true,
        idleUnloadSeconds: 0,
      },
      logger: { info() {}, warn() {} },
      startTimeoutMs: 20_000,
    });
    t.after(() => engine.stop());
    const client = new OrvletSystemOneClient({ url: `http://127.0.0.1:${engine.port}`, token });
    const models = (await engine.request("listModels")) as { id: string }[];
    for (const prefix of [
      "mlx-community/Qwen3-0.6B-4bit",
      "bartowski/Llama-3.2-1B-Instruct-GGUF/",
    ]) {
      const model = models.find((m) => m.id.startsWith(prefix))?.id;
      assert.ok(model, `required cached model ${prefix}`);
      await engine.request("load", { model });
      const started = performance.now();
      const result = await client.evaluate({
        model,
        state: "Paris is the capital of France.",
        questions: {
          country: choice("Which country has Paris as its capital?", {
            France: "France",
            Italy: "Italy",
          }),
          truth: noul("Is Paris the capital of France?"),
          support: score("How strongly does the state support Paris being the French capital?", [
            "unsupported",
            "supported",
          ]),
        },
      });
      assert.equal(result.model, model);
      assert.equal(result.orvlet?.method, "exhaustive_constrained_sequence");
      assert.equal(result.orvlet?.calibration, "uncalibrated");
      assert.equal(result.orvlet?.generations, 6);
      assert.ok(result.usage.input_tokens > 0 && result.usage.output_tokens > 0);
      const sequenceElapsedMs = performance.now() - started;
      const batchStarted = performance.now();
      const batch = await client.evaluate({
        model,
        scoring: "batched_candidate_logits",
        state: "Paris is the capital of France.",
        questions: {
          country: choice("Which country has Paris as its capital?", {
            France: "France",
            Italy: "Italy",
          }),
          truth: noul("Is Paris the capital of France?"),
          support: score("How strongly does the state support Paris being the French capital?", [
            "unsupported",
            "supported",
          ]),
        },
      });
      assert.equal(batch.orvlet?.method, "batched_candidate_logits");
      assert.equal(batch.orvlet?.generations, 0);
      assert.equal(batch.usage.output_tokens, 0);
      assert.equal(batch.orvlet?.compute?.candidate_logits, 6);
      assert.ok(batch.orvlet!.compute!.batch_rows >= 1);
      t.diagnostic(
        JSON.stringify({ model, elapsedMs: performance.now() - batchStarted, ...batch }),
      );
      // Record the actual decisions without turning this two-case smoke into an accuracy benchmark.
      t.diagnostic(JSON.stringify({ model, elapsedMs: sequenceElapsedMs, ...result }));
    }
  },
);
