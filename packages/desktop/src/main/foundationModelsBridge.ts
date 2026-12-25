import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import {
  launchFoundationModelsBridge,
  markFoundationModelsBridgeUnavailable,
  planFoundationModelsBridge,
  type FoundationModelsBridgePlan,
} from "./foundationModelsBridgePlan.js";

/**
 * Supervises the Apple Foundation Models bridge: a small signed-by-omission macOS helper that
 * serves the on-device system language model over loopback, so Orvlet's normal
 * user-configured OpenAI-compatible provider path can drive it with a blank API key.
 *
 * The bridge is optional infrastructure owned by the user's machine. When it is not built
 * (no Swift toolchain, non-macOS, or an older macOS) the provider simply stays unavailable:
 * this module never fabricates a working endpoint.
 */
export interface FoundationModelsBridgeHandle {
  readonly baseUrl: string;
  readonly executablePath: string;
  stop(): Promise<void>;
}

function resolveBridgeExecutable(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "foundation-models", "orvlet-foundation-models")
    : join(app.getAppPath(), "resources", "foundation-models", "orvlet-foundation-models");
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts the bridge once, following `plan`, and publishes the endpoint the helper reports it bound
 * (`launchFoundationModelsBridge`). Returns null when the helper is not available; callers must
 * treat that as "provider unavailable", never as a started endpoint. Without a helper the published
 * endpoint stays `unavailable`.
 */
export async function startFoundationModelsBridge(options: {
  plan: FoundationModelsBridgePlan;
  env: Record<string, string | undefined>;
  logger: { info: (message: string) => void; warn: (message: string) => void };
  signal?: AbortSignal;
}): Promise<FoundationModelsBridgeHandle | null> {
  const executablePath = resolveBridgeExecutable();
  if (!executablePath || !(await isExecutable(executablePath))) {
    markFoundationModelsBridgeUnavailable(options.env);
    return null;
  }

  const launch = await launchFoundationModelsBridge({ ...options, executablePath });
  if (!launch) {
    options.logger.warn("[foundation-models] bridge did not start; the provider is unavailable");
    return null;
  }

  options.logger.info(`[foundation-models] on-device model available at ${launch.baseUrl} (${launch.source} port)`);
  return {
    baseUrl: launch.baseUrl,
    executablePath,
    stop: launch.stop,
  };
}

/**
 * Decides whether this instance starts a bridge (see `planFoundationModelsBridge`). Called before
 * any Host process starts. Publishes `unavailable` until the helper reports its port, and returns
 * null, keeping it so, when there is no helper to start.
 */
export async function prepareFoundationModelsBridge(options: {
  env: Record<string, string | undefined>;
  logger: { info: (message: string) => void; warn: (message: string) => void };
}): Promise<FoundationModelsBridgePlan | null> {
  const executablePath = resolveBridgeExecutable();
  if (!executablePath || !(await isExecutable(executablePath))) {
    // Never keep an endpoint inherited from a parent process: it belongs to another instance.
    markFoundationModelsBridgeUnavailable(options.env);
    return null;
  }
  const stateFilePath = join(app.getPath("userData"), `foundation-models-bridge-${process.pid}.json`);
  return planFoundationModelsBridge({ ...options, stateFilePath });
}

/**
 * Waits until the bridge started or failed, at most `timeoutMs`. A helper that reports its port
 * later still publishes it for processes started from then on.
 */
export async function waitForFoundationModelsBridge(
  start: Promise<unknown> | null,
  timeoutMs: number,
): Promise<void> {
  if (!start) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    start.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}
