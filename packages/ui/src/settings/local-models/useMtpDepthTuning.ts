import { orvletEngineMtpPresetWinnerResultSchema, type OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineMtpTuneReceipt } from "@orvlet/shared/orvlet-engine-runtime";
import { mtpDepthWithheldReasons, type MtpDepthAutotuneResult } from "./MtplxDepthAutotuneDialog.js";
import { useEngineTuning, type EngineTuningAdapter } from "./useEngineTuning.js";

/** The Engine's receipt without the UI's generation tag; the settings owner re-validates it. */
function receiptOf({ engineGeneration: _generation, ...receipt }: MtpDepthAutotuneResult): OrvletEngineMtpTuneReceipt {
  return receipt as unknown as OrvletEngineMtpTuneReceipt;
}

/**
 * MTP depth tuning (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md). MLX targets with an
 * MTP sidecar and GGUF targets loaded with their own MTP layers both report an active `mtpDepth`.
 */
const MTP_DEPTH_TUNING: EngineTuningAdapter<MtpDepthAutotuneResult> = {
  label: "MTP depth",
  noun: "MTP depth",
  canTune: (loaded) => loaded.mtpDepth != null,
  sweep: (provider, tuningId, loaded) =>
    provider.tuneOrvletEngineMTPDepth({ tuningId, model: loaded.id }) as ReturnType<EngineTuningAdapter<MtpDepthAutotuneResult>["sweep"]>,
  cancelSweep: (provider, tuningId) => provider.cancelOrvletEngineMTPDepth(tuningId),
  withheld: mtpDepthWithheldReasons,
  save(settings, operationId, measured, expectedPreset) {
    const save = settings.applyOrvletEngineMtpWinner;
    if (!save || !settings.cancelOrvletEngineMtpWinner) return undefined;
    return save.call(settings, {
      operationId, model: measured.model, alias: measured.alias, bestDepth: measured.bestDepth, expectedPreset,
      // The settings owner re-validates the receipt and refuses a withheld recommendation (row 1115).
      receipt: receiptOf(measured),
      // The binding (row 505): the Engine ignores this choice on another Mac or after the files change.
      ...(measured.device && measured.modelIdentity
        ? { tuning: { device: measured.device, modelIdentity: measured.modelIdentity,
            depth: measured.bestDepth, measuredAt: measured.createdAt } }
        : {}),
    }).then((written) => orvletEngineMtpPresetWinnerResultSchema.parse(written).outcome);
  },
  cancelSave: (settings, operationId) => settings.cancelOrvletEngineMtpWinner?.(operationId),
  saved: (preset, measured) => ((preset as { mtpDepth?: number } | null)?.mtpDepth ?? null) === measured.bestDepth,
};

/** UI projection only: Host owns the sweep, ISettingService owns the persisted preset. */
export function useMtpDepthTuning(input: {
  state: OrvletEngineSupervisorState | undefined;
  onState(state: OrvletEngineSupervisorState): void;
  onError(message: string): void;
}) {
  return useEngineTuning(MTP_DEPTH_TUNING, input);
}
