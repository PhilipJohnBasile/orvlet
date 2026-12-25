/**
 * Pure service-layer helpers for active inference engine routing and lifecycle inspection
 * (specs/in-app-inference-engine-lifecycle-row-3249.md). Main remains the sole install/process owner.
 */
import type {
  ManagedEngineActiveTarget,
  ManagedEngineStatus,
  ManagedEnginesStatus,
} from "@orvlet/shared/managed-engine-installs";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";

export interface ActiveInferenceEngineRoute {
  readonly target: ManagedEngineActiveTarget;
  readonly displayName: string;
  readonly kind: "bundled" | "managed";
  readonly ready: boolean;
  readonly baseUrl?: string;
  readonly version?: string;
  readonly revision?: string;
  readonly reason: string;
}

/**
 * Resolves the effective local inference engine route from Main's managed-engine status and
 * Orvlet Engine supervisor state. Never fabricates readiness or silently switches engines.
 */
export function resolveActiveInferenceRoute(
  managedStatus: ManagedEnginesStatus | null | undefined,
  orvletEngineState?: OrvletEngineSupervisorState | null,
): ActiveInferenceEngineRoute {
  const target: ManagedEngineActiveTarget = managedStatus?.activeEngine ?? "orvlet-engine";
  if (target === "orvlet-engine") {
    const running = orvletEngineState?.process === "running";
    const baseUrl = running && orvletEngineState.port ? `http://127.0.0.1:${orvletEngineState.port}` : undefined;
    return {
      target: "orvlet-engine",
      displayName: "Orvlet Engine",
      kind: "bundled",
      ready: running,
      ...(baseUrl ? { baseUrl } : {}),
      ...(orvletEngineState?.version ? { version: orvletEngineState.version } : {}),
      reason: running
        ? "Bundled Orvlet Engine is running and active."
        : "Bundled Orvlet Engine is selected (currently stopped).",
    };
  }
  const engine: ManagedEngineStatus | undefined = managedStatus?.engines.find(
    (entry) => entry.engine === target,
  );
  if (!engine || !engine.current || engine.removalPending) {
    return {
      target,
      displayName: engine?.name ?? target,
      kind: "managed",
      ready: false,
      reason: engine?.removalPending
        ? `${engine.name} has an incomplete removal and cannot serve requests.`
        : `${engine?.name ?? target} is not installed; install it or switch back to Orvlet Engine.`,
    };
  }
  const running = engine.server.state === "running";
  return {
    target,
    displayName: engine.name,
    kind: "managed",
    ready: running,
    baseUrl: engine.server.baseUrl,
    version: engine.current.tag,
    revision: engine.current.revision,
    reason: running
      ? `${engine.name} ${engine.current.tag} is running at ${engine.server.baseUrl}.`
      : `${engine.name} ${engine.current.tag} is installed and selected (currently ${engine.server.state}).`,
  };
}
