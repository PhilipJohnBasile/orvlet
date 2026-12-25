import { create } from "zustand";
import type { DynamicWorkflowClientConfig } from "@orvlet/shared";
import type { IClientConfigService } from "@orvlet/services";
import { logger } from "@/logger.js";

// ============================================================
// The only copy of the dynamic workflow fast renderer
// ============================================================
//
// The host is the sole decision maker; here we only cache the part it provides: `{ mode, enabled, source }`:
//   - requested only once at the app root in the loader (the sole owner),
//     auto pages and runs are read-only and nothing more;
//   - not carrying forceRefresh. The host instructs the CLI tool strategy with the same 1h period,
//     the renderer alone forces it once; the interface has an entry / "Models without tools" such differences become possible;
//     forced to take away refresh();
//   - Failed requests are treated as disabled (fail-closed), matching the decision in resolveDynamicWorkflowClientConfig,
//     but **failures are not remembered**: changing one service instance will be tested again. mobile `/remote` is before the workspace bridge
//     the unsupported bridge fails, and once the bridge's accessor changes, it must be corrected at that time.

export type DynamicWorkflowAvailabilityStatus = "loading" | "ready";

export interface DynamicWorkflowAvailabilitySnapshot {
  readonly status: DynamicWorkflowAvailabilityStatus;
  /** During loading, false: unknown means unavailable; better for the entry to appear late than to flash. */
  readonly enabled: boolean;
  /** Unset or failed counts as null; `source` is for observation only, distinguishing the "Service Gateway" from the "Local Cover". */
  readonly config: DynamicWorkflowClientConfig | null;
}

interface DynamicWorkflowAvailabilityState extends DynamicWorkflowAvailabilitySnapshot {
  /** Initial count; after the same number of service results is a no-op, joint calls share the same request. */
  ensureLoaded(service: IClientConfigService): Promise<void>;
  /** Cached retrieval (forceRefresh) around the tone and host, for 1h. */
  refresh(service: IClientConfigService): Promise<void>;
}

const INITIAL_SNAPSHOT: DynamicWorkflowAvailabilitySnapshot = {
  status: "loading",
  enabled: false,
  config: null,
};

let inFlight: Promise<void> | null = null;
/** The result (success or failure) service Examples; the same instance does not repeat the request. */
let settledService: IClientConfigService | null = null;

type PublishSnapshot = (snapshot: DynamicWorkflowAvailabilitySnapshot) => void;

async function loadDynamicWorkflowConfig(
  service: IClientConfigService,
  options: { forceRefresh?: boolean },
  publish: PublishSnapshot,
): Promise<void> {
  try {
    const snapshot = await service.getSnapshot(options);
    const config = snapshot.dynamicWorkflow;
    publish({ status: "ready", enabled: config.enabled === true, config });
  } catch (error) {
    logger.warn(
      "[dynamic-workflow] The gray read failure, and dealt with the unfortunate",
      error instanceof Error ? error.message : String(error),
    );
    publish({ status: "ready", enabled: false, config: null });
  } finally {
    settledService = service;
  }
}

export const useDynamicWorkflowAvailabilityStore = create<DynamicWorkflowAvailabilityState>(
  (set, get) => ({
    ...INITIAL_SNAPSHOT,

    ensureLoaded(service): Promise<void> {
      if (settledService === service) return Promise.resolve();
      if (inFlight) {
        // The way may be another service (The Phone `/remote` During the bridge accessor Rather, it will be judged again behind it.
        // If this is the way, then settledService It is equal to it, and it will be delivered immediately above the fate no-op.
        return inFlight.then(() => get().ensureLoaded(service));
      }
      const run = loadDynamicWorkflowConfig(service, {}, set).finally(() => {
        if (inFlight === run) inFlight = null;
      });
      inFlight = run;
      return run;
    },

    refresh(service): Promise<void> {
      return loadDynamicWorkflowConfig(service, { forceRefresh: true }, set);
    },
  }),
);
