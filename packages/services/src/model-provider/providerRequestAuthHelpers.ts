import { availableParallelism, loadavg } from "node:os";
import type { HybridLoad } from "@orvlet/shared/hybrid-routing";
import type { OrvletEnginePort } from "./orvletEnginePort.js";
import type { ProviderRegistryService } from "@orvlet/provider";
import {
  parseLibraryFolderModelId,
  resolveWorkspaceKey,
  type OrvletEngineSupervisorState,
  type OrvletProviderRuntimeHeadersRequestParams,
} from "@orvlet/shared";

type RegistryProvider = NonNullable<ReturnType<ProviderRegistryService["getProvider"]>>;

const MODEL_NOT_FOUND_PATTERN =
  /No model named\s+'[^']+'|The model folder is unavailable\.|model_not_found/u;

/** True when an Orvlet Engine load failure indicates the model or its folder is missing, not OOM. */
export function isOrvletEngineModelNotFoundError(reason: string | undefined): boolean {
  return typeof reason === "string" && MODEL_NOT_FOUND_PATTERN.test(reason);
}

/**
 * Actionable error when an Orvlet Engine model cannot be found on disk (specs/model-library-folders.md):
 * explains unregistered `library/<id>` roots, unavailable volumes, or the active Models folder without
 * falsely framing the failure as a memory refusal or suggesting unverified saved models.
 */
export function missingEngineModelMessage(
  modelId: string,
  rawReason: string | undefined,
  engineState: OrvletEngineSupervisorState | undefined,
): string {
  const detail = rawReason?.trim();
  const parsedLibrary = parseLibraryFolderModelId(modelId);
  const status = engineState?.status;
  if (parsedLibrary) {
    const registered = status?.libraryFolders;
    const isRegistered = registered?.some((folder) => folder.id === parsedLibrary.folderId);
    if (registered !== undefined && !isRegistered) {
      return `The Orvlet Engine could not find '${modelId}' because library folder '${parsedLibrary.folderId}' is not registered. Open Settings → Model library → Library folders and restore '${parsedLibrary.folderId}', or choose an installed model.`;
    }
    const folderStatus = status?.libraryFolderStatus?.find(
      (folder) => folder.id === parsedLibrary.folderId,
    );
    if (folderStatus?.state === "unavailable") {
      return `The Orvlet Engine could not find '${modelId}' because library folder '${parsedLibrary.folderId}' (${folderStatus.path}) is unavailable. Reconnect its volume and refresh Settings → Model library.`;
    }
    return [
      `The Orvlet Engine could not find '${modelId}'.`,
      detail,
      "Open Settings → Model library to verify your Library folders and installed models.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (modelId.startsWith("orvlet/")) {
    const modelsDir = status?.modelsDirectory?.trim();
    if (modelsDir) {
      return `The Orvlet Engine could not find '${modelId}' in the active Models folder (${modelsDir}). Open Settings → Model library to check your Models folder or choose an installed model.`;
    }
  }
  return [
    `The Orvlet Engine could not find '${modelId}'.`,
    detail,
    "Open Settings → Model library to refresh installed models or choose another model.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Formats an Orvlet Engine load failure: missing-model diagnostics for `model_not_found`, memory alternatives otherwise. */
export async function formatOrvletEngineLoadError(
  error: unknown,
  modelId: string,
  provider: RegistryProvider | undefined,
  engine: Pick<OrvletEnginePort, "state"> | undefined,
): Promise<string> {
  const reason = error instanceof Error ? error.message : String(error);
  if (isOrvletEngineModelNotFoundError(reason)) {
    const engineState = await engine?.state?.().catch(() => undefined);
    return missingEngineModelMessage(modelId, reason, engineState);
  }
  return memoryRefusalMessage("The Orvlet Engine could not admit this model.", reason, provider, modelId);
}

/**
 * A memory-admission refusal for a local model (row 3228): the reason, then up to three other
 * enabled models of the same provider the user can try instead, smallest known first. An
 * alternative is named, never promised to fit: admission is checked again when it is chosen.
 */
export function memoryRefusalMessage(
  headline: string,
  reason: string | undefined,
  provider: RegistryProvider | undefined,
  refusedModelId: string,
): string {
  const alternatives = (provider?.models ?? [])
    .filter((model) => model.modelId !== refusedModelId && model.config.enabled)
    .map((model) => ({
      modelId: model.modelId as string,
      memoryBytes: model.config.properties.memoryBytes ?? Number.POSITIVE_INFINITY,
    }))
    .sort((a, b) => a.memoryBytes - b.memoryBytes || a.modelId.localeCompare(b.modelId))
    .slice(0, 3)
    .map((model) => model.modelId);
  return [
    `${headline} ${reason?.trim() ?? ""}`.trim(),
    alternatives.length > 0
      ? `You can try instead: ${alternatives.join(", ")}. Each alternative still needs memory admission.`
      : "No other enabled models are available from this provider. Free memory and retry, or choose another configured provider.",
  ].join(" ");
}

export function providerAuthWorkspaceMatches(
  request: OrvletProviderRuntimeHeadersRequestParams["workspace"],
  owner: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
): boolean {
  return request.workspaceKey === resolveWorkspaceKey(owner) &&
    resolveWorkspaceKey(request) === resolveWorkspaceKey(owner) &&
    request.workspacePath === owner.workspacePath &&
    request.remoteSessionId === owner.remoteSessionId;
}

/** Read-only: never starts the Engine or acquires a lease. */
export async function readHybridMachineLoad(engine: Pick<OrvletEnginePort, "state"> | undefined, templateId: string | null | undefined): Promise<HybridLoad> {
  if (!engine || templateId !== "orvlet-engine") throw new Error("Hybrid / Auto requires this desktop's Orvlet Engine.");
  const state = await engine.state();
  return { cpuLoadPerCore: loadavg()[0]! / availableParallelism(),
    ...(state.status ? { memoryPressure: state.status.conditions.memoryPressure, thermalState: state.status.conditions.thermalState } : {}),
  };
}
