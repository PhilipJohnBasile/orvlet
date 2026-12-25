// The environment-owned browser tabs as a Browser tool backend (specs/environment-browser-tabs.md,
// row 3028). The tabs belong to this Mac and are shared by every paired device and every task; the
// Browser tool reaches them through the registry's agent operations (list, open, navigate,
// evaluate, frame, close) with no new browser of its own.
import type { BrowserBackendDescriptor } from "./backend.js";

/** Browser ids of the environment tabs backend start with this prefix. */
export const ENVIRONMENT_TABS_BROWSER_ID_PREFIX = "env-tabs:";

export function isEnvironmentTabsBrowserId(browserId: unknown): browserId is string {
  return typeof browserId === "string" && browserId.startsWith(ENVIRONMENT_TABS_BROWSER_ID_PREFIX);
}

/** Discovery descriptor: the Mac's environment tabs, opened through the pinned headless Chrome. */
export function buildEnvironmentTabsDescriptor(
  browserId: string,
  generation: number,
): BrowserBackendDescriptor {
  return {
    id: browserId,
    generation,
    type: "cdp",
    name: "Environment browser tabs",
    capabilities: { browser: [], tab: [] },
    apiSupportOverrides: {
      // The registry keeps no per-task claim over a tab (every device sees the same tabs), no
      // viewport control over the shared pages, and no recording.
      "BrowserUser.claimTab": false,
      "BrowserUser.history": false,
      "Tab.setViewportSize": false,
      "BrowserRecordingAPI.start": false,
      "PlaywrightAPI.waitForEvent": false,
    },
    metadata: {
      provider: "orvlet-desktop-environment-tabs",
      environmentTabs: "true",
    },
  };
}
