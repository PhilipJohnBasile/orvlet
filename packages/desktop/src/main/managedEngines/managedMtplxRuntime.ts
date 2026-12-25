/** Reuses existing library/path admission and sandbox protocol; no model or process state lives here. */
import { ensureRapidRuntime, rapidRuntimeEnvironment, rapidSandboxCommand, validateRapidModel } from "./managedRapidRuntime.js";

async function mtplxError(run: () => Promise<void>): Promise<void> {
  try { await run(); } catch (error) {
    if (error instanceof Error) throw new Error(error.message.replaceAll("Rapid-MLX", "MTPLX"), { cause: error });
    throw error;
  }
}
export function validateMtplxModel(path: string, roots: readonly string[]): Promise<void> {
  return mtplxError(() => validateRapidModel(path, roots));
}
export function ensureMtplxRuntime(root: string): Promise<void> {
  return mtplxError(() => ensureRapidRuntime(root));
}
export function mtplxRuntimeEnvironment(root: string, modelPath: string): NodeJS.ProcessEnv {
  const environment = rapidRuntimeEnvironment(root);
  for (const key of Object.keys(environment)) if (key.startsWith("RAPID_MLX_")) delete environment[key];
  return { ...environment, MTPLX_FAN_MODE: "default", MTPLX_SSD_SESSION_CACHE: "off", MTPLX_MODEL_DIRS: modelPath };
}
export function mtplxSandboxCommand(root: string, argv: readonly string[], modelPath: string): string[] {
  const command = rapidSandboxCommand(root, argv);
  command[2] += `(deny file-write* (subpath ${JSON.stringify(modelPath)}))`;
  return command;
}
