// Predictive-routing policy operations of IModelSelectionService (row 1595;
// specs/predictive-router-and-harness-rows1594-1596.md, "Settings control").
import {
  PREDICTIVE_STRATEGIES,
  type PredictiveRoutingSetting,
  type PredictiveStrategy,
} from "@orvlet/shared/predictive-routing";

/** The user-controlled part of the predictive-routing setting; the registry stays Host-owned. */
export interface PredictiveRoutingPolicy {
  readonly enabled: boolean;
  readonly strategy: PredictiveStrategy;
  readonly localOnly: boolean;
}

export interface PredictiveRoutingSource {
  readPredictiveRouting?(): Promise<PredictiveRoutingSetting | undefined>;
  savePredictiveRouting?(
    setting: PredictiveRoutingSetting | undefined,
  ): Promise<PredictiveRoutingSetting | undefined>;
}

export interface PredictiveRoutingOperations {
  /** The policy stored in the Personal provider config; an absent setting reads as off. */
  getPredictiveRouting(): Promise<PredictiveRoutingPolicy>;
  /** Saves the policy; registry and tuning fields already stored are kept. */
  setPredictiveRouting(policy: PredictiveRoutingPolicy): Promise<PredictiveRoutingPolicy>;
}

export function toPredictiveRoutingPolicy(setting: PredictiveRoutingSetting | undefined): PredictiveRoutingPolicy {
  return {
    enabled: setting?.enabled === true,
    strategy: setting?.strategy ?? "balanced",
    localOnly: setting?.localOnly === true,
  };
}

export function createPredictiveRoutingOperations(
  source: PredictiveRoutingSource | undefined,
  ensureReady: () => Promise<void>,
  isDisposed: () => boolean,
  log: { info(context: undefined, message: string): void },
): PredictiveRoutingOperations {
  return {
    getPredictiveRouting: async () => {
      await ensureReady();
      if (isDisposed()) throw new Error("ModelSelectionService already dispose");
      return toPredictiveRoutingPolicy(await source?.readPredictiveRouting?.());
    },
    setPredictiveRouting: async (policy) => {
      await ensureReady();
      if (isDisposed()) throw new Error("ModelSelectionService already dispose");
      if (!source?.readPredictiveRouting || !source.savePredictiveRouting) {
        throw new Error("The routing policy cannot be saved in this environment.");
      }
      // Renderer input is validated at runtime; only the three user-facing fields are accepted.
      if (
        typeof policy?.enabled !== "boolean" ||
        typeof policy.localOnly !== "boolean" ||
        !(PREDICTIVE_STRATEGIES as readonly string[]).includes(policy.strategy)
      ) {
        throw new Error("The routing policy is not valid.");
      }
      const current = await source.readPredictiveRouting();
      const saved = await source.savePredictiveRouting({
        ...current,
        enabled: policy.enabled,
        strategy: policy.strategy,
        localOnly: policy.localOnly,
      });
      log.info(undefined, `Predictive routing ${policy.enabled ? "on" : "off"}: ${policy.strategy}`);
      return toPredictiveRoutingPolicy(saved);
    },
  };
}
