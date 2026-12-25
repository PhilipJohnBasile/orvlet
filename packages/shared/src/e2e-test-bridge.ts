export interface E2ETestBridgeEnvironment {
  VITE_ORVLET_E2E_STORE_BRIDGE?: string;
  ORVLET_E2E_RUN_ID?: string;
}

/**
 * Main/preload of E2E Capacity must be used at the same time build flag and real runner run id.
 * ORVLET_ENV=test The product environment cannot be expanded renderer can be read.
 */
export function shouldEnableE2ETestBridge(env: E2ETestBridgeEnvironment): boolean {
  return env.VITE_ORVLET_E2E_STORE_BRIDGE === "1" && Boolean(env.ORVLET_E2E_RUN_ID?.trim());
}
