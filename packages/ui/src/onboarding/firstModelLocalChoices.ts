// "Ready now on this Mac" on the Your Mac card (specs/onboarding.md, first-run stream rank 5): chat models
// already on this Mac. Reads only through the provider settings service; writes nothing.
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type { IProviderSettingsService, LocalRuntimeModel, LocalRuntimeStatus } from "@orvlet/services";
import { logger } from "@/logger.js";

/** A model already on this Mac that the card offers with "Use this" (specs/onboarding.md, "Ready now on this Mac"). */
export interface FirstModelLocalChoice {
  readonly key: string;
  readonly label: string;
  /** Where it runs: "Orvlet Engine", "Ollama", "LM Studio" or "Apple Foundation Models". */
  readonly source: string;
  readonly target:
    | { readonly kind: "engine"; readonly engineModel: OrvletEngineModel }
    | { readonly kind: "runtime"; readonly runtime: LocalRuntimeStatus; readonly model: LocalRuntimeModel };
}

/** `off`: not checked (remote workspace, or no service); `checking`; `done`. */
export type FirstModelLocalChoicesStatus = "off" | "checking" | "done";

/** Runtimes whose models the first-model card offers; other detected servers stay in Models → Local models. */
const READY_RUNTIME_TEMPLATES: Readonly<Record<string, string>> = {
  ollama: "Ollama",
  "lm-studio": "LM Studio",
  "apple-foundation-models": "Apple Foundation Models",
};

/**
 * Lists chat models already on this Mac: installed Orvlet Engine models and, unless offline, the chat
 * models of Ollama, LM Studio and Apple Foundation Models answering on their loopback ports. Each
 * source fails on its own; a failure lists nothing for that source.
 */
export async function findReadyLocalModels(
  service: Partial<Pick<IProviderSettingsService, "listOrvletEngineModels" | "listLocalRuntimes">>,
  options: { readonly offline?: boolean } = {},
): Promise<FirstModelLocalChoice[]> {
  const enginePromise: Promise<readonly OrvletEngineModel[]> =
    typeof service.listOrvletEngineModels === "function"
      ? service.listOrvletEngineModels(true).catch((reason: unknown) => {
          logger.debug("[first-model] listing installed engine models failed", reason);
          return [];
        })
      : Promise.resolve([]);
  const runtimesPromise: Promise<readonly LocalRuntimeStatus[]> =
    !options.offline && typeof service.listLocalRuntimes === "function"
      ? service.listLocalRuntimes().catch((reason: unknown) => {
          logger.debug("[first-model] probing local runtimes failed", reason);
          return [];
        })
      : Promise.resolve([]);
  const [engineModels, runtimes] = await Promise.all([enginePromise, runtimesPromise]);
  const choices: FirstModelLocalChoice[] = [];
  for (const engineModel of engineModels) {
    if (engineModel.kind !== "chat") continue;
    choices.push({
      key: `engine:${engineModel.id}`,
      label: engineModel.name.trim() || engineModel.id,
      source: "Orvlet Engine",
      target: { kind: "engine", engineModel },
    });
  }
  for (const runtime of runtimes) {
    const source = READY_RUNTIME_TEMPLATES[runtime.templateId];
    if (!source || runtime.requiresApiKey) continue;
    for (const model of runtime.models) {
      if (model.kind !== "chat") continue;
      choices.push({
        key: `runtime:${runtime.baseUrl}:${model.modelId}`,
        label: model.modelId,
        source,
        target: { kind: "runtime", runtime, model },
      });
    }
  }
  return choices;
}
