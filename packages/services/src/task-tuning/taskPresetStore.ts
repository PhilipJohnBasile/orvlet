// Local store for per-model, per-task tuning presets (row 2927, specs/task-knob-tuning.md). One JSON file per
// (model key, task) under the Host's state folder: 0700 folder, 0600 files, atomic writes, validated on read,
// nothing leaves the machine.
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getOrvletDataRootDir } from "../paths.js";
import {
  isPresetStale, requestTaskKnobsSchema, taskPresetSchema, TASK_KINDS, type RequestTaskPresets, type TaskKind, type TaskPreset,
} from "@orvlet/shared/task-tuning";

export interface TaskPresetStore {
  /** The saved preset, or undefined when none, unreadable or no longer valid. */
  load(modelKey: string, task: TaskKind): Promise<TaskPreset | undefined>;
  save(preset: TaskPreset): Promise<void>;
  remove(modelKey: string, task: TaskKind): Promise<void>;
  /** Every valid preset of one model. */
  list(modelKey: string): Promise<TaskPreset[]>;
  /** The preset to apply now: fresh (engine version and model files still match) and with at least one knob. */
  resolve(modelKey: string, task: TaskKind, current: { engineVersion: string; modelSignature: string }): Promise<TaskPreset | undefined>;
  /**
   * The request knobs of every fresh preset of one model, by task kind (row 2927 delivery). A preset made
   * by another engine version is stale and left out; `engineVersion` undefined skips that check.
   */
  requestPresets(modelKey: string, engineVersion: string | undefined): Promise<RequestTaskPresets>;
}

/** The Host's preset folder: `<Orvlet data root>/task-presets` (0700). */
export function taskPresetDirectory(): string {
  return join(getOrvletDataRootDir(), "task-presets");
}

const fileName = (modelKey: string, task: TaskKind) => `${createHash("sha256").update(modelKey).digest("hex").slice(0, 32)}-${task}.json`;

export function createTaskPresetStore(directory: string): TaskPresetStore {
  const path = (modelKey: string, task: TaskKind) => join(directory, fileName(modelKey, task));
  const read = async (file: string, modelKey: string): Promise<TaskPreset | undefined> => {
    try {
      const parsed = taskPresetSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
      return parsed.success && parsed.data.modelKey === modelKey ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    load: (modelKey, task) => read(path(modelKey, task), modelKey),
    async save(preset) {
      const valid = taskPresetSchema.parse(preset);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = path(valid.modelKey, valid.task);
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(valid, null, 2), { mode: 0o600 });
      await chmod(temporary, 0o600).catch(() => undefined);
      await rename(temporary, file);
    },
    remove: (modelKey, task) => rm(path(modelKey, task), { force: true }),
    async list(modelKey) {
      const found: TaskPreset[] = [];
      for (const task of TASK_KINDS) {
        const preset = await read(path(modelKey, task), modelKey);
        if (preset) found.push(preset);
      }
      return found;
    },
    async requestPresets(modelKey, engineVersion) {
      const result: RequestTaskPresets = {};
      for (const task of TASK_KINDS) {
        const preset = await read(path(modelKey, task), modelKey);
        if (!preset || (engineVersion !== undefined && preset.engineVersion !== engineVersion)) continue;
        const knobs = requestTaskKnobsSchema.safeParse(Object.fromEntries(Object.entries(preset.knobs)
          .filter(([key]) => key in requestTaskKnobsSchema.shape)));
        if (knobs.success && Object.keys(knobs.data).length > 0) result[task] = knobs.data;
      }
      return result;
    },
    async resolve(modelKey, task, current) {
      const preset = await read(path(modelKey, task), modelKey);
      if (!preset || isPresetStale(preset, current) || Object.keys(preset.knobs).length === 0) return undefined;
      return preset;
    },
  };
}

