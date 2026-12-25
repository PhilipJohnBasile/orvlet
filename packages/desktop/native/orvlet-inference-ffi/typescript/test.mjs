// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const stagedSdk = path.resolve(here, "../../../resources/orvlet-engine/sdk");
const modulePath = process.env.ORVLET_TS_SDK_MODULE
  ?? path.join(stagedSdk, "typescript/index.js");
const libraryPath = process.env.ORVLET_INFERENCE_LIBRARY
  ?? path.join(stagedSdk, "lib/libOrvletInferenceFFI.dylib");

const hasStagedSdk = fs.existsSync(modulePath) && fs.existsSync(libraryPath);

test("staged TypeScript SDK loads and exposes ABI_VERSION = 1", { skip: !hasStagedSdk }, async () => {
  const sdk = await import(pathToFileURL(modulePath).href);
  assert.equal(sdk.ABI_VERSION, 1);
  assert.equal(typeof sdk.Engine, "function");
  assert.equal(typeof sdk.InferenceError, "function");
});

test("Engine.create rejects relative library path with invalid_input", { skip: !hasStagedSdk }, async () => {
  const { Engine, InferenceError } = await import(pathToFileURL(modulePath).href);
  await assert.rejects(
    () => Engine.create("relative/libOrvletInferenceFFI.dylib"),
    (err) => err instanceof InferenceError && err.code === "invalid_input",
  );
});

test("Engine.complete validates sampling/logprob bounds before crossing FFI", { skip: !hasStagedSdk }, async () => {
  const { Engine, InferenceError } = await import(pathToFileURL(modulePath).href);
  const engine = await Engine.create(libraryPath, { idleUnloadSeconds: 0, promptReuse: false });
  try {
    await assert.rejects(
      () => engine.complete({ model: "orvlet/none", messages: [{ role: "user", content: "hi" }], topP: 1.5 }),
      (err) => err instanceof InferenceError && err.code === "invalid_input",
    );
    await assert.rejects(
      () => engine.complete({ model: "orvlet/none", messages: [{ role: "user", content: "hi" }], topLogprobs: 99 }),
      (err) => err instanceof InferenceError && err.code === "invalid_input",
    );
    await assert.rejects(
      () => engine.complete({ model: "orvlet/none", messages: [{ role: "user", content: "hi" }], seed: 1.5 }),
      (err) => err instanceof InferenceError && err.code === "invalid_input",
    );
    await assert.rejects(
      () => engine.complete({ model: "orvlet/none", messages: [{ role: "user", content: "hi" }], stop: Array.from({ length: 17 }, () => "x") }),
      (err) => err instanceof InferenceError && err.code === "invalid_input",
    );
    const deltas = [];
    await assert.rejects(
      () =>
        engine.complete({
          model: "orvlet/nonexistent-model-id",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 4,
          temperature: 0,
          topP: 0.9,
          stop: ["END"],
          seed: 42,
          responseSchema: { type: "object" },
          tools: [{ name: "ping", description: "pong", parametersJSON: '{"type":"object"}', strict: true }],
          topLogprobs: 2,
          onDelta: (delta) => deltas.push(delta),
        }),
      (err) => err instanceof InferenceError && err.code === "model_not_found",
    );
    assert.deepEqual(deltas, []);
  } finally {
    await engine.close();
  }
  assert.equal(engine.liveHandles(), 0);
});
