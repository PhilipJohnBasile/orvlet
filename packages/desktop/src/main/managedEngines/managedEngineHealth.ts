/**
 * Explicit on-demand health and version inspection for a managed inference engine
 * (specs/in-app-inference-engine-lifecycle-row-3249.md). Never runs on a timer or retries.
 */
import type {
  ManagedEngineHealthCheck,
  ManagedEngineRecipe,
} from "@orvlet/shared/managed-engine-installs";
import { validateRemovalBuild } from "./managedEngineRemoval.js";
import type { ManagedEngineStore } from "./managedEngineStore.js";
import { MANAGED_ENGINE_HOST, type EngineState } from "./managedEngineStatusView.js";

function healthEndpointPath(recipe: ManagedEngineRecipe): string {
  switch (recipe.buildKind) {
    case "go-ollama":
      return "/api/version";
    case "python-venv":
      return "/system_stats";
    case "release-mistralrs":
    case "release-llmster":
      return "/v1/models";
    case "python-vllm-metal":
      return "/version";
    case "python-sglang":
      return "/server_info";
    default:
      return "/health";
  }
}

class ListenerOwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ListenerOwnershipError";
  }
}

class OwnedServerExitedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnedServerExitedError";
  }
}

function extractVersion(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["version", "daemonVersion", "tag"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0 && value.length <= 96) {
      return value.trim();
    }
  }
  return undefined;
}

export async function inspectManagedEngineHealth(options: {
  readonly recipe: ManagedEngineRecipe;
  readonly state: EngineState;
  readonly store: ManagedEngineStore;
  readonly port: number;
  readonly ownsListener: (pid: number | undefined) => Promise<boolean>;
  readonly fetchImpl: typeof fetch;
}): Promise<ManagedEngineHealthCheck> {
  const { recipe, state, store, port, fetchImpl } = options;
  const checkedAt = new Date().toISOString();
  const origin = `http://${MANAGED_ENGINE_HOST}:${port}`;
  const endpoint = `${origin}${healthEndpointPath(recipe)}`;
  const record = state.record;

  if (state.damaged) {
    return {
      engine: recipe.engine,
      state: "corrupted",
      checkedAt,
      executableIntact: false,
      endpoint,
      detail: "Install record is damaged and was left in place.",
    };
  }
  if (record?.removalPending) {
    return {
      engine: recipe.engine,
      state: "removal-pending",
      checkedAt,
      ...(record.current ? { installedVersion: record.current.tag, installedRevision: record.current.revision } : {}),
      endpoint,
      detail: "Previous removal did not finish. Retry Remove before using this engine.",
    };
  }
  const current = record?.current;
  if (!current) {
    return {
      engine: recipe.engine,
      state: "not-installed",
      checkedAt,
      endpoint,
      detail: `${recipe.name} is not installed.`,
    };
  }

  try {
    await validateRemovalBuild(store, recipe, record, current);
  } catch (error) {
    return {
      engine: recipe.engine,
      state: "corrupted",
      checkedAt,
      installedVersion: current.tag,
      installedRevision: current.revision,
      executableIntact: false,
      endpoint,
      detail: `Integrity check failed for ${recipe.name} ${current.tag}. ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (state.serverState !== "running" || !state.server || state.server.process.exit) {
    return {
      engine: recipe.engine,
      state: "stopped",
      checkedAt,
      installedVersion: current.tag,
      installedRevision: current.revision,
      executableIntact: true,
      endpoint,
      detail: `Installed ${current.tag} verified (SHA-256 intact); server is currently ${state.serverState}.`,
    };
  }

  const server = state.server;
  const started = Date.now();
  try {
    if (!await options.ownsListener(server.process.pid)) {
      throw new ListenerOwnershipError("Listener ownership was not established.");
    }
    const response = await fetchImpl(endpoint, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(2_500),
    });
    const latencyMs = Math.max(0, Date.now() - started);
    if (state.server !== server || server.process.exit) {
      throw new OwnedServerExitedError("The owned server exited during verification.");
    }
    if (!response.ok) {
      return {
        engine: recipe.engine,
        state: "degraded",
        checkedAt,
        installedVersion: current.tag,
        installedRevision: current.revision,
        executableIntact: true,
        endpoint,
        latencyMs,
        detail: `Owned loopback server answered HTTP ${response.status} at ${healthEndpointPath(recipe)}.`,
      };
    }
    let runningVersion: string | undefined;
    try {
      runningVersion = extractVersion(await response.json());
    } catch {
      runningVersion = undefined;
    }
    if (state.server !== server || server.process.exit) {
      throw new OwnedServerExitedError("The owned server exited during verification.");
    }
    if (!await options.ownsListener(server.process.pid)) {
      throw new ListenerOwnershipError("Listener ownership changed during verification.");
    }
    return {
      engine: recipe.engine,
      state: "healthy",
      checkedAt,
      installedVersion: current.tag,
      installedRevision: current.revision,
      ...(runningVersion ? { runningVersion } : {}),
      executableIntact: true,
      endpoint,
      latencyMs,
      detail: runningVersion
        ? `Healthy (${runningVersion}) · binary verified · ${latencyMs} ms loopback probe.`
        : `Loopback answered in ${latencyMs} ms · installed build ${current.tag} verified · running version was not reported.`,
    };
  } catch (error) {
    if (error instanceof ListenerOwnershipError) {
      return {
        engine: recipe.engine,
        state: "ownership-mismatch",
        checkedAt,
        installedVersion: current.tag,
        installedRevision: current.revision,
        executableIntact: true,
        endpoint,
        detail: `${error.message} Another process may hold port ${port} or the listener is not loopback-only.`,
      };
    }
    if (error instanceof OwnedServerExitedError) {
      return {
        engine: recipe.engine,
        state: "stopped",
        checkedAt,
        installedVersion: current.tag,
        installedRevision: current.revision,
        executableIntact: true,
        endpoint,
        detail: error.message,
      };
    }
    return {
      engine: recipe.engine,
      state: "unreachable",
      checkedAt,
      installedVersion: current.tag,
      installedRevision: current.revision,
      executableIntact: true,
      endpoint,
      detail: `Owned server did not answer loopback probe at ${endpoint}.`,
    };
  }
}
