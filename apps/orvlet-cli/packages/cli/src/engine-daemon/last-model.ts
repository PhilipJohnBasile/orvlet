// `orvlet engine up` resumes the last picked model when the daemon was started unattended
// (specs/orvlet-engine-last-model-resume-row-2281.md). It only ever calls `load`; it never asks
// the engine for a download. A missing model or a changed revision leaves the daemon idle and
// says why.
import type { OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { orvletEngineModelSchema, orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import type { ProviderHostControl } from "@orvlet/shared/provider-host-control";
import {
  lastModelStillMatches,
  modelRevisionDigest,
  readEngineLastModel,
  type EngineLastModel,
} from "@orvlet/shared/provider-host-last-model";

export type EngineResumeState = "none" | "resumed" | "missing" | "changed" | "unavailable" | "failed";

export interface EngineResumeReport {
  readonly state: EngineResumeState;
  readonly model?: string;
  readonly savedAt?: number;
  readonly message?: string;
  readonly status?: OrvletEngineStatus;
}

const LOAD_TIMEOUT_MS = 15 * 60_000;

/** Reads the record without touching the engine (for tests and `status`). */
export async function lastPickedModel(folder: string): Promise<EngineLastModel | undefined> {
  return readEngineLastModel(folder);
}

/**
 * Resume one model through the daemon's control connection. `port` is the engine port the keeper
 * announced, used only in the human sentence.
 */
export async function resumeLastPickedModel(
  folder: string,
  control: ProviderHostControl,
): Promise<EngineResumeReport> {
  const saved = await readEngineLastModel(folder);
  if (!saved) return { state: "none" };

  let models: ReturnType<typeof orvletEngineModelSchema.parse>[];
  try {
    const listed = orvletEngineModelSchema.array().safeParse(await control.request("listModels", {}, 120_000));
    if (!listed.success) {
      return { state: "unavailable", model: saved.modelId, savedAt: saved.savedAt,
        message: "The engine did not return a model list this CLI can read; the daemon started idle." };
    }
    models = listed.data;
  } catch (error) {
    return { state: "unavailable", model: saved.modelId, savedAt: saved.savedAt,
      message: `${error instanceof Error ? error.message : String(error)} The daemon started idle.` };
  }

  const entry = models.find((model) => model.id === saved.modelId);
  if (!entry) {
    return {
      state: "missing",
      model: saved.modelId,
      savedAt: saved.savedAt,
      message: `The last picked model ${saved.modelId} is no longer in the Library or any library folder. The daemon started idle; nothing was downloaded. Load a model with: orvlet engine load <model>`,
    };
  }

  const current = await modelRevisionDigest(entry.path);
  if (!lastModelStillMatches(saved, current)) {
    const before = saved.revisionDigest?.slice(0, 12) ?? "no recorded revision";
    const after = current?.slice(0, 12) ?? "no revision";
    return {
      state: "changed",
      model: saved.modelId,
      savedAt: saved.savedAt,
      message: `The files of ${saved.modelId} changed since it was last picked (pinned revision ${before}, now ${after}). The daemon started idle; nothing was loaded and nothing was downloaded.`,
    };
  }

  try {
    const loaded = await control.request("load", { model: saved.modelId }, LOAD_TIMEOUT_MS);
    const status = orvletEngineStatusSchema.safeParse(loaded);
    return {
      state: "resumed",
      model: saved.modelId,
      savedAt: saved.savedAt,
      ...(status.success ? { status: status.data } : {}),
      message: `Resuming ${saved.modelId} (picked ${new Date(saved.savedAt).toISOString()}).`,
    };
  } catch (error) {
    return {
      state: "failed",
      model: saved.modelId,
      savedAt: saved.savedAt,
      message: `The last picked model ${saved.modelId} could not be loaded: ${error instanceof Error ? error.message : String(error)}. The daemon stays running and idle.`,
    };
  }
}
