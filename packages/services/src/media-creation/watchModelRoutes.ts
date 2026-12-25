// Watch models the bundled engine runs natively, as Create-tab routes (rows 2714 and 2716, specs/model-watch-oct-2026.md, "Native routes").
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { WATCH_MODELS, watchModelEntry, watchModelRouteId } from "@orvlet/shared";
import type { LocalToolRouteConfig } from "@orvlet/shared/media-tool-routes";
import { createLocalToolMediaRoute, type ResolvedRoute } from "./toolMediaRoutes.js";

export interface WatchModelRouteModel {
  readonly id: string;
  readonly name?: string | null;
  readonly path: string;
}

export interface WatchModelRouteOptions {
  models: () => Promise<readonly WatchModelRouteModel[]>;
  /** The bundled `orvlet-engine` executable Main passes to the Host; without it the routes say why they cannot run. */
  engineBinary: () => string | undefined;
}

async function engineProblem(binary: string | undefined): Promise<string | undefined> {
  if (!binary || !isAbsolute(binary)) return "The Orvlet Engine executable is not available in this build.";
  try {
    return (await stat(binary)).isFile() ? undefined : `${binary} is not a file.`;
  } catch {
    return `${binary} does not exist on this Mac.`;
  }
}

/**
 * One local route per watch model that has a native engine route and whose weights are in the models folder.
 * The engine runs the job itself (`orvlet-engine <command> --model <folder> --job <job folder>`): no Python, no network.
 */
export async function addWatchModelRoutes(entries: ResolvedRoute[], options: WatchModelRouteOptions, onWarning?: (message: string) => void): Promise<void> {
  let models: readonly WatchModelRouteModel[];
  try {
    models = await options.models();
  } catch (error) {
    onWarning?.(`Watch models: the model library could not be read (${error instanceof Error ? error.message : String(error)}).`);
    return;
  }
  const binary = options.engineBinary();
  const reason = await engineProblem(binary);
  for (const model of WATCH_MODELS) {
    const route = model.engineRoute;
    const installed = route ? watchModelEntry(model, models) : undefined;
    if (!route || !installed || !isAbsolute(installed.path)) continue;
    const program: string = typeof binary === "string" && isAbsolute(binary) ? binary : "/nonexistent/orvlet-engine";
    const config: LocalToolRouteConfig = {
      id: watchModelRouteId(model),
      label: route.label,
      on: "local",
      command: [program, route.command, "--model", installed.path, "--job"],
      model: model.repository,
      license: model.license.name ?? model.license.id ?? "Unknown licence",
      modalities: { [route.modality]: { maxCount: 1, acceptsInputAssets: true } },
      timeoutMinutes: route.timeoutMinutes,
      env: {},
      passEnv: [],
      note: "",
    };
    entries.push({ route: createLocalToolMediaRoute(config), available: reason === undefined, ...(reason ? { reason } : {}) });
  }
}
