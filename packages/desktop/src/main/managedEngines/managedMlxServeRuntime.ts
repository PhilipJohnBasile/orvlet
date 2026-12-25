/** Native runtime uses the existing local library and sandbox boundaries, never another owner. */
import { ensureMtplxRuntime, mtplxRuntimeEnvironment, mtplxSandboxCommand, validateMtplxModel } from "./managedMtplxRuntime.js";

export { mtplxSandboxCommand as mlxServeSandboxCommand };
async function nativeError(run: () => Promise<void>): Promise<void> {
  try { await run(); } catch (error) {
    if (error instanceof Error) throw new Error(error.message.replaceAll("MTPLX", "native mlx-serve"), { cause: error });
    throw error;
  }
}
export const validateMlxServeModel = (path: string, roots: readonly string[]) => nativeError(() => validateMtplxModel(path, roots));
export const ensureMlxServeRuntime = (root: string) => nativeError(() => ensureMtplxRuntime(root));
export function mlxServeRuntimeEnvironment(root: string): NodeJS.ProcessEnv {
  const env = mtplxRuntimeEnvironment(root, "");
  for (const key of Object.keys(env)) if (key.startsWith("MTPLX_")) delete env[key];
  return env;
}
