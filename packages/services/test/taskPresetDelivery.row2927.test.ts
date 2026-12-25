// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2927 delivery: saved presets reach an Orvlet Engine request, are chosen by the request's task kind
// and fill only the knobs the request leaves unset; the search reply decides what is saved.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { taskTuneOutcome } from "@orvlet/shared/task-tuning-search";
import { createTaskPresetStore } from "../src/task-tuning/taskPresetStore.js";
import { withEngineTaskPresets } from "../src/task-tuning/engineTaskPresetAuth.js";
import { orvletEngineTaskPresets } from "../src/task-tuning/orvletEngineTaskPresets.js";

const preset = (over: Record<string, unknown> = {}) => ({
  version: 1 as const, modelKey: "library/m/gemma", task: "reasoning" as const, knobs: { temperature: 0.2, topK: 20, kvPrecision: "int8" as const },
  reason: "quality" as const, baselinePassRate: 0.6, presetPassRate: 0.9, baselineTokensPerSecond: 40, presetTokensPerSecond: 41,
  budgetSeconds: 900, engineVersion: "0.2.0", modelSignature: "library/m/gemma", createdAt: 1, ...over,
});

test("request presets carry only request knobs of fresh presets, by task kind", async () => {
  const store = createTaskPresetStore(join(await mkdtemp(join(tmpdir(), "orvlet-2927-")), "presets"));
  await store.save(preset());
  await store.save(preset({ task: "coding", knobs: { presencePenalty: 0 }, engineVersion: "0.1.0" }));
  assert.deepEqual(await store.requestPresets("library/m/gemma", "0.2.0"), {
    reasoning: { temperature: 0.2, topK: 20, kvPrecision: "int8" },
  });
  assert.deepEqual(Object.keys(await store.requestPresets("library/m/gemma", undefined)).sort(), ["coding", "reasoning"]);
  assert.deepEqual(await store.requestPresets("library/other", "0.2.0"), {});
});

test("the Host adds presets only to Orvlet Engine replies, never to BERT tasks or other providers", async () => {
  const request = (modelId: string) => ({ modelSelection: { providerId: "p", modelId } }) as never;
  const engineReply = { headersApplied: true as const, requestAuth: { apiKey: "t", baseUrl: "http://127.0.0.1:4100/v1" } };
  const presets = async () => ({ chat: { temperature: 0.5 } });
  const engine = withEngineTaskPresets(async () => engineReply, presets);
  assert.deepEqual((await engine(request("library/m/gemma"))).headersApplied && (await engine(request("library/m/gemma"))), {
    ...engineReply, requestAuth: { ...engineReply.requestAuth, taskPresets: { chat: { temperature: 0.5 } } },
  });
  const cloud = withEngineTaskPresets(async () => ({ headersApplied: true as const, requestAuth: { apiKey: "k" } }), presets);
  assert.equal("taskPresets" in ((await cloud(request("m"))) as { requestAuth: object }).requestAuth, false);
  const none = withEngineTaskPresets(async () => engineReply, async () => ({}));
  assert.equal("taskPresets" in ((await none(request("library/m/gemma"))) as { requestAuth: object }).requestAuth, false);
});

const entry = (config: Record<string, unknown>, rates: number[], seconds: number) => ({ config, rates, seconds, outputTokens: 400, peakMemoryBytes: 1e9 });
const search = (combined?: ReturnType<typeof entry>) => ({
  model: "library/m/gemma", category: "math", total: 12,
  report: { baseline: entry({ temperature: 1, topK: 64, topP: 0.95 }, [0.5, 0.58], 10), baselineConfig: { temperature: 1 }, noiseBand: 0.08,
    tolerance: 0, entries: [entry({ temperature: 0.2 }, [0.83], 10)], ...(combined ? { combined } : {}), rejected: [] },
});

test("a confirmed preset that beats the card beyond noise is saved; otherwise the card stays", () => {
  const meta = { modelKey: "library/m/gemma", engineVersion: "0.2.0", modelSignature: "library/m/gemma", budgetSeconds: 900, now: 5 };
  const better = taskTuneOutcome("reasoning", search(entry({ temperature: 0.2, topK: 64, topP: 0.95 }, [0.83, 0.92], 9.5)), meta);
  assert.equal(better.chosen.reason, "quality");
  assert.equal(better.preset?.knobs.temperature, 0.2);
  assert.equal(better.preset?.knobEffects?.find((effect) => effect.knob === "temperature")?.measurement, "knob");
  assert.equal(better.preset?.task, "reasoning");
  assert.equal(better.candidates.length, 1);
  const same = taskTuneOutcome("reasoning", search(entry({ temperature: 0.9 }, [0.5, 0.58], 10)), meta);
  assert.equal(same.chosen.reason, "defaults");
  assert.equal(same.preset, undefined);
  assert.equal(taskTuneOutcome("reasoning", search(), meta).preset, undefined);
  const fullCardReport = {
    model: "library/m/gemma", category: "code", total: 8,
    report: {
      baseline: entry({ temperature: 1, topK: 64, topP: 0.95 }, [1, 1], 10),
      baselineConfig: { temperature: 1, topK: 64, topP: 0.95 },
      noiseBand: 0.125, tolerance: 0,
      entries: [
        entry({ temperature: 0, topK: 64, topP: 0.95 }, [1], 5),
        entry({ temperature: 1, topK: 64, topP: 0.9 }, [1], 6),
        entry({ profile: "compact", temperature: 1, topK: 64, topP: 0.95 }, [0.9], 5.5),
      ],
      combined: entry({ temperature: 0, topK: 64, topP: 0.9 }, [1, 1], 5.2),
      rejected: [],
    },
  };
  const diffed = taskTuneOutcome("coding", fullCardReport, meta);
  assert.equal(diffed.candidates.length, 2);
  assert.deepEqual(diffed.preset?.knobs, { temperature: 0, topP: 0.9 });
  assert.deepEqual(diffed.preset?.knobEffects?.map((item) => [item.knob, item.measurement]), [["temperature", "knob"], ["topP", "knob"]]);
});

test("taskTune saves the decided preset; taskPresetRemove brings the card back", async () => {
  const store = createTaskPresetStore(join(await mkdtemp(join(tmpdir(), "orvlet-2927-")), "presets"));
  const engine = {
    state: async () => ({ process: "running" as const, generation: 1, version: "0.2.0" }),
    tuning: async () => ({ taskSearch: search(entry({ temperature: 0.2 }, [0.83, 0.92], 9.5)) }),
  };
  const tuned = await orvletEngineTaskPresets({ action: "taskTune", model: "library/m/gemma", task: "reasoning", taskBudgetMinutes: 1 }, engine as never, store);
  assert.equal(tuned.taskTune?.saved, true);
  assert.equal(tuned.taskPresets?.[0]?.engineVersion, "0.2.0");
  const removed = await orvletEngineTaskPresets({ action: "taskPresetRemove", model: "library/m/gemma", task: "reasoning" }, engine as never, store);
  assert.deepEqual(removed.taskPresets, []);
});
