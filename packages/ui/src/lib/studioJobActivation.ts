// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure target resolvers for Studio `Use it` and Orvlet Engine model discovery projection
 * (specs/studio.md, "Direct handoff to chat"). No I/O.
 */
import {
  formatModelDisplayName,
  type OrvletEngineModel,
  type TrainingJob,
  type TrainingStateView,
} from "@orvlet/shared";
import { flintClientLimits } from "@orvlet/shared/agent-launchers";
import type { DiscoveredModel } from "@orvlet/services";

/** GGUF models default to a 32K serving window unless explicitly loaded larger (llama.cpp). */
const GGUF_DEFAULT_CONTEXT = 32_768;

export type StudioJobActivationTarget =
  | {
      readonly kind: "adapter";
      readonly baseModelId: string;
      readonly adapterId: string;
      readonly adapterName: string;
      readonly displayLabel: string;
    }
  | {
      readonly kind: "model";
      readonly model: OrvletEngineModel;
      readonly displayLabel: string;
    }
  | {
      readonly kind: "unsupported";
      readonly reason: string;
    };

function normalizePath(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
}

function pathLeaf(value: string): string {
  return normalizePath(value).split("/").filter(Boolean).at(-1) ?? "";
}

function modelFolderSlug(name: string): string {
  return name.trim().replace(/\s+/gu, "-").replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 80);
}

/** Projects an `OrvletEngineModel` into the `DiscoveredModel` shape `addDiscoveredModels` accepts. */
export function discoveredModelFromOrvletEngineModel(
  model: OrvletEngineModel,
  loaded?: { readonly id: string; readonly contextTokens: number },
): DiscoveredModel {
  const trained =
    typeof model.contextTokens === "number" && model.contextTokens > 0
      ? model.contextTokens
      : undefined;
  const serving =
    loaded?.id === model.id
      ? loaded.contextTokens
      : trained && model.format === "gguf"
        ? Math.min(trained, GGUF_DEFAULT_CONTEXT)
        : trained;
  return {
    modelId: model.id,
    displayName: model.name,
    ...(serving ? { contextWindow: serving } : {}),
    ...(serving && model.kind !== "embedding" && /flint/iu.test(model.id)
      ? { maxOutputTokens: flintClientLimits(serving).output }
      : {}),
    ...(trained && serving && trained > serving ? { maxContextWindow: trained } : {}),
    ...(model.sizeBytes > 0 ? { sizeBytes: model.sizeBytes } : {}),
    loaded: loaded?.id === model.id,
    kind: model.kind === "embedding" ? "embedding" : "chat",
    ...(model.kind === "embedding" ? {} : { supportsJsonSchemaOutput: true }),
    ...(model.kind === "chat" && model.capabilities?.includes("reasoning")
      ? { supportsReasoning: true }
      : {}),
    ...(model.kind === "chat"
      ? {
          supportsImage: model.format !== "gguf" && model.capabilities?.includes("vision") === true,
          supportsAudio: model.format !== "gguf" && model.capabilities?.includes("audio") === true,
        }
      : {}),
    ...(model.kind === "chat" && model.capabilities
      ? { supportsToolCall: model.capabilities.includes("tools") }
      : {}),
  };
}

/** Pure resolver mapping a completed Studio job to the adapter or engine chat model to activate. */
export function resolveStudioJobActivationTarget(
  job: TrainingJob,
  state: Pick<TrainingStateView, "adapters">,
  engineModels: readonly OrvletEngineModel[],
): StudioJobActivationTarget {
  const adapter = state.adapters.find(
    (view) =>
      (job.adapterId && view.record.id === job.adapterId) ||
      view.record.name === job.name,
  );

  const adapterKind =
    job.kind === "train" || job.kind === "distill" || job.kind === "vlm" || job.kind === "mtp";
  if (adapterKind && (adapter || (job.adapterId && job.baseModel))) {
    if (adapter?.record.hyperparameters.fineTuneType === "full") {
      return {
        kind: "unsupported",
        reason:
          "Full fine-tunes cannot be attached as a LoRA adapter. Fuse this run into a standalone model in Models settings to chat with it.",
      };
    }
    const baseModelId = adapter?.record.baseModel?.trim() || job.baseModel?.trim() || "";
    const adapterId = adapter?.record.id?.trim() || job.adapterId?.trim() || "";
    if (!baseModelId || !adapterId) {
      return {
        kind: "unsupported",
        reason: `Could not identify the base model or adapter for ${job.name}. Open Models settings to inspect it.`,
      };
    }
    const adapterName = adapter?.record.name?.trim() || job.name;
    return {
      kind: "adapter",
      baseModelId,
      adapterId,
      adapterName,
      displayLabel: `${adapterName} on ${formatModelDisplayName(baseModelId)}`,
    };
  }

  const normalizedOutput = normalizePath(job.outputPath);
  const outputLeaf = normalizedOutput ? pathLeaf(normalizedOutput) : "";
  const slug = modelFolderSlug(job.name);
  const candidateIds = new Set(
    [
      outputLeaf ? `orvlet/${outputLeaf}` : "",
      slug ? `orvlet/${slug}` : "",
      job.name.trim(),
    ].filter(Boolean),
  );

  const matchedModel =
    (normalizedOutput
      ? engineModels.find((candidate) => normalizePath(candidate.path) === normalizedOutput)
      : undefined) ??
    engineModels.find((candidate) => candidateIds.has(candidate.id)) ??
    (outputLeaf
      ? engineModels.find(
          (candidate) =>
            candidate.source === "orvlet" && pathLeaf(candidate.path) === outputLeaf,
        )
      : undefined);

  if (matchedModel) {
    if (matchedModel.kind !== "chat") {
      return {
        kind: "unsupported",
        reason: `${job.name} is listed as a ${matchedModel.kind} model and cannot be selected for chat.`,
      };
    }
    return {
      kind: "model",
      model: matchedModel,
      displayLabel: formatModelDisplayName(matchedModel.name || matchedModel.id),
    };
  }

  if (job.kind === "pretrain") {
    return {
      kind: "unsupported",
      reason:
        "Scratch pretraining experiments are not registered as chat models in the engine yet. Open Models settings to inspect or convert it.",
    };
  }

  return {
    kind: "unsupported",
    reason: `Could not find ${job.name} in the local engine's chat models. Open Models settings to refresh or configure it.`,
  };
}
