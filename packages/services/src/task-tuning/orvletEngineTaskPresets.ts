// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2927 (specs/task-knob-tuning.md): the Host side of task presets for the loaded Orvlet Engine model.
// `taskTune` runs the engine's staged search for one task kind, applies the task acceptance rule and saves
// the preset when it beats the model card; `taskPresets` lists what is saved; `taskPresetRemove` deletes one.
// Everything stays on this Mac.
import type { OrvletEngineTuningRequest, OrvletEngineTuningView } from "@orvlet/shared/orvlet-engine-tuning";
import { DEFAULT_TASK_TUNING_BUDGET_MINUTES } from "@orvlet/shared/task-tuning";
import { taskTuneOutcome } from "@orvlet/shared/task-tuning-search";
import type { OrvletEnginePort } from "../model-provider/orvletEnginePort.js";
import { createTaskPresetStore, taskPresetDirectory, type TaskPresetStore } from "./taskPresetStore.js";

export async function orvletEngineTaskPresets(
  request: OrvletEngineTuningRequest,
  engine: Pick<OrvletEnginePort, "tuning" | "state">,
  store: TaskPresetStore = createTaskPresetStore(taskPresetDirectory()),
): Promise<OrvletEngineTuningView> {
  const model = request.model;
  if (!model) throw new Error("Choose the loaded model.");
  if (request.action === "taskPresets") return { taskPresets: await store.list(model) };
  if (request.action === "taskPresetRemove") {
    if (!request.task) throw new Error("Choose the task preset to remove.");
    await store.remove(model, request.task);
    return { taskPresets: await store.list(model) };
  }
  if (!request.task) throw new Error("Choose the task kind to tune.");
  if (!engine.tuning) throw new Error("The Orvlet Engine is not available.");
  const minutes = request.taskBudgetMinutes ?? DEFAULT_TASK_TUNING_BUDGET_MINUTES;
  const started = Date.now();
  const view = await engine.tuning({ action: "taskSearch", model, task: request.task, taskBudgetMinutes: minutes });
  const version = (await engine.state().catch(() => undefined))?.version ?? "unknown";
  const outcome = taskTuneOutcome(request.task, view.taskSearch, {
    modelKey: model, engineVersion: version, modelSignature: model, budgetSeconds: Math.round(minutes * 60),
  });
  if (outcome.preset) await store.save(outcome.preset);
  return {
    taskPresets: await store.list(model),
    taskTune: {
      task: request.task, saved: Boolean(outcome.preset), reason: outcome.chosen.reason, suiteTasks: outcome.suiteTasks,
      noiseBand: outcome.noiseBand, secondsUsed: (Date.now() - started) / 1000, baseline: outcome.baseline,
      candidates: [...outcome.candidates], ...(outcome.confirmed ? { confirmed: outcome.confirmed } : {}),
    },
  };
}
