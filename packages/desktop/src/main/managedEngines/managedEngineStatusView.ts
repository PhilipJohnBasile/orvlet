import { basename, dirname } from "node:path";
import { release } from "node:os";
/**
 * The per-engine state the manager owns and the status view it reports
 * (specs/managed-engine-installs-row-1631.md). Pure: no I/O.
 */
import { managedEngineCompatibility } from "@orvlet/shared/managed-engine-installs";
import type {
  ManagedEngineHealthCheck,
  ManagedEngineOperation,
  ManagedEngineRecipe,
  ManagedEngineRecord,
  ManagedEngineServerState,
  ManagedEngineStatus,
} from "@orvlet/shared/managed-engine-installs";
import { managedEngineStartArguments } from "./managedEngineInstaller.js";
import type { OwnedProcess } from "./managedEngineProcess.js";
import { probeManagedMlxLm } from "./managedMlxLmReadiness.js";

export const MANAGED_ENGINE_HOST = "127.0.0.1";

export interface EngineServer {
  readonly process: OwnedProcess;
  readonly revision: string;
  settled?: Promise<void>;
  startedAt?: string;
  stopRequested: boolean;
}

export interface EngineState {
  record?: ManagedEngineRecord;
  /** Installation admission token; process identity remains owned by the broker. */
  enrolledLaunch?: symbol;
  /** A vision projector found beside the chosen GGUF when Start read the folder (row 2457). */
  projectorPath?: string;
  damaged?: boolean;
  operation?: ManagedEngineOperation;
  abort?: AbortController;
  serverState: ManagedEngineServerState;
  server?: EngineServer;
  message?: string;
  logTail?: string[];
  /** The last install's complete output (`<engine folder>/last-install.log`). */
  logPath?: string;
  /** Most recent explicit health inspection snapshot. */
  health?: ManagedEngineHealthCheck;
}

/** The current build's start command (absolute executable first), when it can start. */
export function managedEngineStartCommand(
  recipe: ManagedEngineRecipe,
  state: EngineState,
  port: number,
  ctxTokens?: number,
  projectorPath?: string,
): string[] | undefined {
  const current = state.record?.current;
  if (!current || state.record?.removalPending) return undefined;
  try {
    return [
      current.executablePath,
      ...managedEngineStartArguments(recipe, current.installPath, {
        ...(state.record?.modelPath ? { modelPath: state.record.modelPath } : {}),
        ...(projectorPath ? { projectorPath } : {}),
        ...(ctxTokens ? { ctxTokens } : {}),
        host: MANAGED_ENGINE_HOST,
        port,
      }),
    ];
  } catch {
    return undefined;
  }
}

export function managedEngineStatusView(recipe: ManagedEngineRecipe, state: EngineState, port: number): ManagedEngineStatus {
  const current = state.record?.current;
  const currentIndex = current ? recipe.revisions.findIndex((revision) => revision.commit === current.revision) : -1;
  const newest = recipe.revisions.at(-1);
  // Offered only when the catalog has a revision after the current one (never a downgrade).
  const updateAvailable =
    current && newest && newest.commit !== current.revision && (currentIndex === -1 || currentIndex < recipe.revisions.length - 1)
      ? newest
      : undefined;
  const command = managedEngineStartCommand(recipe, state, port, undefined, state.projectorPath);
  const server = state.server;
  const live = server !== undefined && state.serverState !== "stopped" && state.serverState !== "failed";
  return {
    ...(recipe.platforms ? { compatibility: managedEngineCompatibility(recipe, process.platform, process.arch, release()) } : {}),
    ...(recipe.license ? { license: recipe.license } : {}),
    engine: recipe.engine,
    name: recipe.name,
    description: recipe.description,
    sourceUrl: recipe.sourceUrl,
    revisions: recipe.revisions,
    needsModel: recipe.needsModel,
    ...(state.enrolledLaunch ? { enrolledLaunchActive: true } : {}),
    ...(state.record?.removalPending ? { removalPending: true } : {}),
    ...(current ? { current } : {}),
    ...(state.record?.previous ? { previous: state.record.previous } : {}),
    ...(updateAvailable && !state.record?.removalPending ? { updateAvailable } : {}),
    ...(state.record?.modelPath ? { modelPath: state.record.modelPath } : {}),
    ...(state.operation ? { operation: state.operation } : {}),
    server: {
      state: state.serverState,
      baseUrl: `http://${MANAGED_ENGINE_HOST}:${port}`,
      ...(live && server.process.pid !== undefined ? { pid: server.process.pid } : {}),
      ...(server?.startedAt && state.serverState === "running" ? { startedAt: server.startedAt } : {}),
      ...(live ? { revision: server.revision } : {}),
    },
    ...(command ? { startCommand: command } : {}),
    ...(recipe.providerTemplateId ? { providerTemplateId: recipe.providerTemplateId } : {}),
    ...(state.message ? { message: state.message } : {}),
    ...(state.logTail && state.logTail.length > 0 && state.message ? { logTail: state.logTail } : {}),
    ...(state.logPath && state.message ? { hasLog: true } : {}),
    ...(state.damaged ? { recordDamaged: true } : {}),
    ...(state.health ? { health: state.health } : {}),
  };
}

/** Polls the engine's readiness path until it answers 200, the process exits or the deadline passes. */
export async function waitForManagedEngineReady(options: {
  readonly recipe: ManagedEngineRecipe;
  readonly origin: string;
  readonly expectedModelPath?: string;
  readonly expectedVersion?: string;
  readonly ownsListener?: () => Promise<boolean>;
  readonly owned: OwnedProcess;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly quitting: () => boolean;
  readonly within: (promise: Promise<unknown>, ms: number) => Promise<void>;
}): Promise<void> {
  const { recipe, owned } = options;
  const deadline = Date.now() + options.timeoutMs;
  const isolated = recipe.buildKind === "release-mistralrs" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm") || recipe.buildKind === "python-vllm-metal" || recipe.buildKind === "go-ollama" || recipe.buildKind === "python-omlx" || recipe.buildKind === "python-rapid" || (recipe.buildKind === "python-mtplx" || recipe.buildKind === "release-mlx-serve");
  const verifyListener = isolated || recipe.buildKind === "cmake-llama-server" || recipe.buildKind === "python-venv";
  const path = (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm") ? "/health" : recipe.buildKind === "python-vllm-metal" ? "/health" : (recipe.buildKind === "python-mtplx" || recipe.buildKind === "release-mlx-serve") ? "/health" : recipe.buildKind === "python-rapid" ? "/health" : recipe.buildKind === "python-omlx" ? "/health" : recipe.buildKind === "go-ollama" ? "/api/version" : recipe.buildKind === "cmake-llama-server" ? "/health" : "/system_stats";
  let modelProbeAttempted = false;
  for (;;) {
    if (options.quitting()) throw new Error("Orvlet is quitting; the engine was stopped.");
    if (owned.exit) throw new Error(`${recipe.name} exited before it was ready (${owned.exit.description}).`);
    try {
      const listenerOwned = !verifyListener || await options.ownsListener?.() === true;
      if (listenerOwned && recipe.buildKind === "release-mistralrs") {
        const response = await options.fetchImpl(`${options.origin}/v1/models`, { redirect: "error", signal: AbortSignal.timeout(1000) });
        const body: unknown = response.ok ? await response.json() : null;
        const identity = options.expectedModelPath ? dirname(options.expectedModelPath) : undefined;
        if (identity && body && typeof body === "object" && "data" in body && Array.isArray(body.data)
          && body.data.some((row: unknown) => row && typeof row === "object" && "id" in row && row.id === identity
            && "root" in row && row.root === identity && "status" in row && row.status === "loaded"
            && "owned_by" in row && row.owned_by === "local"
            && (!("tools_available" in row) || row.tools_available === null || row.tools_available === false)
            && (!("mcp_tools_count" in row) || row.mcp_tools_count === null || row.mcp_tools_count === 0)
            && (!("mcp_servers_connected" in row) || row.mcp_servers_connected === null || row.mcp_servers_connected === 0))
          && await options.ownsListener?.() && !owned.exit && !options.quitting() && Date.now() < deadline) return;
        throw new Error("mistral.rs has not established the selected loaded local model without agent tools.");
      }
      if (listenerOwned) {
        const response = await options.fetchImpl(`${options.origin}${path}`, { redirect: "error", signal: AbortSignal.timeout(1_000) });
        if (response.ok && !owned.exit) {
          if (!isolated) {
            if (!verifyListener || (await options.ownsListener?.() === true && !owned.exit && !options.quitting() && Date.now() < deadline)) {
              return;
            }
            throw new Error(`${recipe.name} did not retain an owned loopback listener during readiness verification.`);
          }
          if (recipe.buildKind === "python-mlx-lm") {
            const health: unknown = await response.json();
            const modelsResponse = await options.fetchImpl(`${options.origin}/v1/models`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const models: unknown = modelsResponse.ok ? await modelsResponse.json() : null;
            if (health && typeof health === "object" && "status" in health && health.status === "ok"
              && options.expectedModelPath && models && typeof models === "object" && "data" in models && Array.isArray(models.data)
              && models.data.some((row: unknown) => row && typeof row === "object" && "id" in row && row.id === options.expectedModelPath)
              && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) {
              modelProbeAttempted = true;
              await probeManagedMlxLm({ ...options, modelPath: options.expectedModelPath, deadline });
              return;
            }
            throw new Error("MLX LM did not establish health and the selected local model path.");
          }
          if (recipe.buildKind === "python-sglang") {
            const serverResponse = await options.fetchImpl(`${options.origin}/server_info`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const server: unknown = serverResponse.ok ? await serverResponse.json() : null;
            const modelResponse = await options.fetchImpl(`${options.origin}/model_info`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const model: unknown = modelResponse.ok ? await modelResponse.json() : null;
            if (server && typeof server === "object" && "version" in server && server.version === options.expectedVersion
              && model && typeof model === "object" && "model_path" in model && model.model_path === options.expectedModelPath
              && "served_model_name" in model && model.served_model_name === "orvlet-managed-sglang"
              && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) return;
            throw new Error("SGLang did not establish the reviewed version and selected local model.");
          }
          if (recipe.buildKind === "python-vllm-metal") {
            const versionResponse = await options.fetchImpl(`${options.origin}/version`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const version: unknown = versionResponse.ok ? await versionResponse.json() : null;
            const modelsResponse = await options.fetchImpl(`${options.origin}/v1/models`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const models: unknown = modelsResponse.ok ? await modelsResponse.json() : null;
            if (version && typeof version === "object" && "version" in version && version.version === "0.33.0"
              && models && typeof models === "object" && "data" in models && Array.isArray(models.data)
              && models.data.some((row: unknown) => row && typeof row === "object" && "id" in row && row.id === "orvlet-managed-vllm-metal" && "root" in row && row.root === options.expectedModelPath)
              && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) return;
            throw new Error("vLLM did not establish the reviewed core version and selected local model.");
          }
          if (recipe.buildKind === "release-mlx-serve") {
            const health: unknown = await response.json();
            if (!health || typeof health !== "object" || !("status" in health) || health.status !== "ok") throw new Error("Native engine not healthy.");
            const versionResponse = await options.fetchImpl(`${options.origin}/api/version`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const version: unknown = versionResponse.ok ? await versionResponse.json() : null;
            const modelsResponse = await options.fetchImpl(`${options.origin}/v1/models`, { redirect: "error", signal: AbortSignal.timeout(1000) });
            const models: unknown = modelsResponse.ok ? await modelsResponse.json() : null;
            if (version && typeof version === "object" && "version" in version && version.version === options.expectedVersion
              && options.expectedModelPath && models && typeof models === "object" && "data" in models && Array.isArray(models.data)
              && models.data.some((row: unknown) => row && typeof row === "object" && "id" in row && row.id === basename(options.expectedModelPath!)
                && "loaded" in row && row.loaded === true && "state" in row && row.state === "ready"
                && "bytes_resident" in row && typeof row.bytes_resident === "number" && row.bytes_resident > 0)
              && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) return;
            throw new Error("Native mlx-serve has not established the reviewed version and loaded local model.");
          }
          if (recipe.buildKind === "python-mtplx") {
            const health: unknown = await response.json();
            if (typeof health === "object" && health !== null && "ok" in health && health.ok === true
              && "model_path" in health && health.model_path === options.expectedModelPath
              && "model" in health && health.model === "orvlet-managed-mtplx"
              && "fan_mode" in health && health.fan_mode === "default"
              && "fan_boost_active" in health && health.fan_boost_active === false
              && "generation_mode" in health && health.generation_mode === "ar"
              && "load_mtp" in health && health.load_mtp === false
              && "startup" in health && typeof health.startup === "object" && health.startup !== null
              && "pid" in health.startup && health.startup.pid === owned.pid
              && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) return;
            throw new Error("MTPLX did not establish the selected local model and reviewed runtime mode.");
          }
          if (recipe.buildKind === "python-rapid") {
            const health: unknown = await response.json();
            if (typeof health === "object" && health !== null && "status" in health && health.status === "healthy"
              && "ready" in health && health.ready === true && "model_loaded" in health && health.model_loaded === true
              && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) return;
            throw new Error("Rapid-MLX has not loaded its local model.");
          }
          if (recipe.buildKind === "python-omlx") {
            const health: unknown = await response.json();
            if (typeof health !== "object" || health === null || !("status" in health) || health.status !== "healthy") throw new Error("oMLX not healthy");
          }
          const versionResponse = recipe.buildKind === "python-omlx"
            ? await options.fetchImpl(`${options.origin}/api/status`, { redirect: "error", signal: AbortSignal.timeout(1_000) }) : response;
          if (!versionResponse.ok) throw new Error("Version endpoint did not answer successfully.");
          const body: unknown = await versionResponse.json();
          if (typeof body === "object" && body !== null && "version" in body
            && body.version === options.expectedVersion && await options.ownsListener?.() && !owned.exit && Date.now() < deadline) return;
        }
      }
    } catch (error) {
      if (modelProbeAttempted) throw error;
      // Not listening yet.
    }
    if (Date.now() >= deadline) throw new Error(verifyListener
      ? `${recipe.name} did not establish an owned loopback listener${isolated ? " with the expected version" : ""} before the readiness deadline.`
      : `${recipe.name} did not answer within ${Math.round(options.timeoutMs / 1000)} seconds.`);
    await options.within(owned.exited, options.pollIntervalMs);
  }
}
