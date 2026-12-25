import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  FOUNDATION_MODELS_BASE_URL_ENV,
  FOUNDATION_MODELS_DEFAULT_PORT,
  FOUNDATION_MODELS_STATE_FILE_ENV,
  FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT,
  type FoundationModelsBridgeStateRecord,
} from "@orvlet/shared/foundation-models-endpoint";
import { RestartBackoff, waitForRestartDelay, type RestartBackoffOptions } from "@orvlet/shared/restart-backoff";
import {
  startFoundationModelsProcess,
  type FoundationModelsProcessHandle,
} from "./foundationModelsProcess.js";

/**
 * Chooses the loopback port of this instance's Apple Foundation Models bridge and publishes the
 * endpoint the helper actually bound (specs/foundation-models-supervision.md, "Port and endpoint").
 *
 * Every desktop instance owns its own bridge. The helper is asked for the well-known port 18090;
 * when another process holds it (a second Orvlet instance, a test instance, any other program) the
 * helper exits with status 3 and is started again on a port the system assigns. The endpoint is
 * published in `ORVLET_FOUNDATION_MODELS_BASE_URL` only after the helper reported the port it bound,
 * so an instance never points at a helper another instance started, even when both start at once.
 * Until then, and whenever this instance has no helper, the variable holds `unavailable`, and
 * requests addressed to the well-known endpoint fail instead of reaching another instance's helper.
 */

/** Explicit bridge port for this instance (1-65535). Useful for test instances. */
export const FOUNDATION_MODELS_BRIDGE_PORT_ENV = "ORVLET_FOUNDATION_MODELS_BRIDGE_PORT";
/** Any of 1, true, yes or on: this instance starts no bridge. */
export const FOUNDATION_MODELS_BRIDGE_DISABLE_ENV = "ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE";
/** Overrides the helper itself reads; the supervisor passes its choice as arguments instead. */
const HELPER_ADDRESS_OVERRIDE_ENV = ["ORVLET_FOUNDATION_MODELS_PORT", "ORVLET_FOUNDATION_MODELS_HOST"];
/** The helper's exit status when it cannot bind its address. */
const HELPER_ADDRESS_IN_USE_EXIT_CODE = 3;

export const FOUNDATION_MODELS_BRIDGE_HOST = "127.0.0.1";

export interface FoundationModelsBridgePlan {
  /** The port the helper is asked for first. */
  readonly port: number;
  /** "default": the well-known port, with a system-assigned port when it is taken. */
  readonly source: "default" | "explicit";
}

export interface FoundationModelsBridgeLaunch {
  readonly port: number;
  readonly baseUrl: string;
  /** How the port was chosen, for the log. */
  readonly source: "default" | "fallback" | "explicit";
  stop(): Promise<void>;
}

type Env = Record<string, string | undefined>;
type Logger = { info: (message: string) => void; warn: (message: string) => void };

function isTruthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function parseExplicitPort(value: string | undefined): number | null | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

export function foundationModelsBridgeBaseUrl(port: number): string {
  return `http://${FOUNDATION_MODELS_BRIDGE_HOST}:${port}/v1`;
}

/** Atomically writes the private 0600 bridge state file when configured. */
export function writeFoundationModelsBridgeState(
  env: Env,
  state: FoundationModelsBridgeStateRecord,
): void {
  const statePath = env[FOUNDATION_MODELS_STATE_FILE_ENV]?.trim();
  if (!statePath) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
    const tempPath = `${statePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tempPath, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, statePath);
  } catch {
    // Best-effort: fallback env variable still governs newly spawned children.
  }
}

/** Removes the private runtime state file on instance shutdown. */
export function removeFoundationModelsBridgeStateFile(env: Env): void {
  const statePath = env[FOUNDATION_MODELS_STATE_FILE_ENV]?.trim();
  if (!statePath) return;
  try {
    rmSync(statePath, { force: true });
  } catch {
    // Ignore cleanup races at shutdown.
  }
}

/** Marks this instance as having no bridge, replacing any endpoint inherited or published earlier. */
export function markFoundationModelsBridgeUnavailable(env: Env): void {
  env[FOUNDATION_MODELS_BASE_URL_ENV] = FOUNDATION_MODELS_UNAVAILABLE_ENDPOINT;
  writeFoundationModelsBridgeState(env, { status: "unavailable" });
}

/**
 * Decides whether and on which port this instance's bridge is started. Publishes no endpoint: an
 * endpoint inherited from a parent process belongs to another instance and is replaced by
 * `unavailable` until `launchFoundationModelsBridge` learns the helper's bound port. Returns null
 * when the bridge is disabled.
 */
export async function planFoundationModelsBridge(options: {
  env: Env;
  logger: Logger;
  stateFilePath?: string;
}): Promise<FoundationModelsBridgePlan | null> {
  const { env, logger } = options;
  if (options.stateFilePath) {
    env[FOUNDATION_MODELS_STATE_FILE_ENV] = options.stateFilePath;
  } else {
    delete env[FOUNDATION_MODELS_STATE_FILE_ENV];
  }
  markFoundationModelsBridgeUnavailable(env);
  if (isTruthy(env[FOUNDATION_MODELS_BRIDGE_DISABLE_ENV])) {
    logger.info(`[foundation-models] bridge disabled by ${FOUNDATION_MODELS_BRIDGE_DISABLE_ENV}`);
    return null;
  }
  const explicit = parseExplicitPort(env[FOUNDATION_MODELS_BRIDGE_PORT_ENV]);
  if (explicit === null) {
    logger.warn(
      `[foundation-models] ignoring ${FOUNDATION_MODELS_BRIDGE_PORT_ENV}=${env[FOUNDATION_MODELS_BRIDGE_PORT_ENV]}: expected a port from 1 to 65535`,
    );
  }
  return typeof explicit === "number"
    ? { port: explicit, source: "explicit" }
    : { port: FOUNDATION_MODELS_DEFAULT_PORT, source: "default" };
}

/**
 * Starts the helper on the planned port and publishes the endpoint it reports. A helper that cannot
 * bind the well-known port (status 3) is started once more on a system-assigned port; an explicit
 * port is used as is. Returns null, leaving the endpoint `unavailable`, when no helper started.
 *
 * When a supervised helper exits unexpectedly after reporting readiness, the supervisor marks the
 * bridge unavailable, backs off via `@orvlet/shared/restart-backoff`, and relaunches it with a
 * fresh per-process stdin bearer token.
 */
export async function launchFoundationModelsBridge(options: {
  plan: FoundationModelsBridgePlan;
  env: Env;
  executablePath: string;
  logger: Logger;
  signal?: AbortSignal;
  startProcess?: typeof startFoundationModelsProcess;
  /** Pass `--auth-stdin` and deliver a random 32-byte bearer token on stdin (default true). */
  useStdinAuth?: boolean;
  /** Restart backoff configuration for unexpected post-readiness helper crashes. */
  restartBackoff?: RestartBackoffOptions;
}): Promise<FoundationModelsBridgeLaunch | null> {
  const { plan, env, logger } = options;
  const startProcess = options.startProcess ?? startFoundationModelsProcess;
  const useStdinAuth = options.useStdinAuth !== false;
  const backoff = new RestartBackoff(options.restartBackoff);
  const supervisorAbort = new AbortController();
  let stopped = false;
  let activeHandle: FoundationModelsProcessHandle | null = null;
  let activeBaseUrl: string | undefined;
  let restartPromise: Promise<void> | null = null;

  const onParentAbort = () => {
    stopped = true;
    supervisorAbort.abort();
  };
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  if (options.signal?.aborted) onParentAbort();

  const startOnce = async (
    onUnexpectedExit: (startedAt: number, code: number | null, exitSignal: NodeJS.Signals | null) => void,
  ): Promise<{
    handle: FoundationModelsProcessHandle;
    port: number;
    baseUrl: string;
    authToken?: string;
    source: FoundationModelsBridgeLaunch["source"];
  } | null> => {
    const attempt = async (
      port: number,
    ): Promise<{
      handle: FoundationModelsProcessHandle | null;
      exitCode?: number | null;
      authToken?: string;
    }> => {
      let exitCode: number | null | undefined;
      const authToken = useStdinAuth ? randomBytes(32).toString("hex") : undefined;
      const startedAt = Date.now();
      const args = [
        "--host",
        FOUNDATION_MODELS_BRIDGE_HOST,
        "--port",
        String(port),
        ...(useStdinAuth ? ["--auth-stdin"] : []),
      ];
      const handle = await startProcess({
        executablePath: options.executablePath,
        args,
        env: foundationModelsHelperEnv(env),
        ...(authToken ? { authToken } : {}),
        logger,
        signal: supervisorAbort.signal,
        onEarlyExit: (code) => {
          exitCode = code;
        },
        onExit: (code, exitSignal) => {
          onUnexpectedExit(startedAt, code, exitSignal);
        },
      });
      return { handle, exitCode, ...(authToken ? { authToken } : {}) };
    };

    let source: FoundationModelsBridgeLaunch["source"] = plan.source;
    let requestedPort = plan.port;
    let result = await attempt(requestedPort);
    if (
      !result.handle &&
      plan.source === "default" &&
      result.exitCode === HELPER_ADDRESS_IN_USE_EXIT_CODE &&
      !supervisorAbort.signal.aborted
    ) {
      logger.info(
        `[foundation-models] port ${plan.port} is in use by another process; this instance's bridge uses a port the system assigns`,
      );
      source = "fallback";
      requestedPort = 0;
      result = await attempt(requestedPort);
    }
    const { handle, authToken } = result;
    if (!handle) {
      markFoundationModelsBridgeUnavailable(env);
      return null;
    }
    // Only the helper knows which port it bound; with port 0 nothing else can be trusted.
    const port = handle.port ?? (requestedPort !== 0 ? requestedPort : undefined);
    if (port === undefined || (requestedPort !== 0 && port !== requestedPort)) {
      logger.warn("[foundation-models] bridge did not report the port it bound; the provider is unavailable");
      await handle.stop();
      markFoundationModelsBridgeUnavailable(env);
      return null;
    }
    const baseUrl = foundationModelsBridgeBaseUrl(port);
    return { handle, port, baseUrl, source, ...(authToken ? { authToken } : {}) };
  };

  const publishReady = (baseUrl: string, authToken?: string) => {
    activeBaseUrl = baseUrl;
    env[FOUNDATION_MODELS_BASE_URL_ENV] = baseUrl;
    writeFoundationModelsBridgeState(env, {
      status: "ready",
      baseUrl,
      ...(authToken ? { authToken } : {}),
    });
  };

  const scheduleRestart = (startedAt: number, code: number | null, exitSignal: NodeJS.Signals | null) => {
    if (stopped || supervisorAbort.signal.aborted) return;
    activeHandle = null;
    markFoundationModelsBridgeUnavailable(env);
    backoff.recordExit({ startedAt, unexpected: true });
    logger.warn(
      `[foundation-models] bridge exited unexpectedly (code=${code ?? "null"}, signal=${exitSignal ?? "none"}); scheduling restart`,
    );
    const runRestart = async () => {
      while (!stopped && !supervisorAbort.signal.aborted) {
        const decision = backoff.nextStart();
        if (decision.kind === "blocked") {
          logger.warn("[foundation-models] bridge crashed repeatedly; automatic restarts paused");
          return;
        }
        if (decision.delayMs > 0) {
          await waitForRestartDelay(decision.delayMs, supervisorAbort.signal).catch(() => undefined);
          if (stopped || supervisorAbort.signal.aborted) return;
        }
        const relaunched = await startOnce(scheduleRestart);
        if (relaunched) {
          if (stopped || supervisorAbort.signal.aborted) {
            await relaunched.handle.stop().catch(() => undefined);
            return;
          }
          activeHandle = relaunched.handle;
          publishReady(relaunched.baseUrl, relaunched.authToken);
          logger.info(
            `[foundation-models] restarted bridge at ${relaunched.baseUrl} (${relaunched.source} port)`,
          );
          return;
        }
        backoff.recordExit({ startedAt: Date.now(), unexpected: true });
      }
    };
    restartPromise = runRestart().finally(() => {
      restartPromise = null;
    });
  };

  const initial = await startOnce(scheduleRestart);
  if (!initial) {
    options.signal?.removeEventListener("abort", onParentAbort);
    return null;
  }
  activeHandle = initial.handle;
  publishReady(initial.baseUrl, initial.authToken);
  return {
    port: initial.port,
    baseUrl: initial.baseUrl,
    source: initial.source,
    stop: async () => {
      stopped = true;
      supervisorAbort.abort();
      options.signal?.removeEventListener("abort", onParentAbort);
      if (activeBaseUrl && env[FOUNDATION_MODELS_BASE_URL_ENV] === activeBaseUrl) {
        markFoundationModelsBridgeUnavailable(env);
      } else {
        writeFoundationModelsBridgeState(env, { status: "unavailable" });
      }
      const handleToStop = activeHandle;
      activeHandle = null;
      await handleToStop?.stop();
      await restartPromise?.catch(() => undefined);
      removeFoundationModelsBridgeStateFile(env);
    },
  };
}

/** The helper's environment: the supervisor's choice of address must not be overridden. */
export function foundationModelsHelperEnv(env: Env): Env {
  const helperEnv = { ...env };
  for (const key of HELPER_ADDRESS_OVERRIDE_ENV) delete helperEnv[key];
  return helperEnv;
}
