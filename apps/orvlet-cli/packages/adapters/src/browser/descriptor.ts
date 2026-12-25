import type { BrowserBackendDescriptor } from "@orvlet/contracts";

export function createManagedCdpDescriptor(
  browserId: string,
  generation: number,
): BrowserBackendDescriptor {
  return {
    id: browserId,
    generation,
    type: "cdp",
    name: "Orvlet Headless Chromium",
    capabilities: {
      browser: [],
      tab: [],
    },
    apiSupportOverrides: {
      "BrowserUser.openTabs": false,
      "BrowserUser.history": false,
      "PlaywrightAPI.waitForEvent": false,
      "PlaywrightDownload.path": false,
      "PlaywrightFileChooser.setFiles": false,
      "PlaywrightLocator.downloadMedia": false,
      "PlaywrightLocator.evaluate": false,
      "CUAAPI.downloadMedia": false,
      "DomCUAAPI.downloadMedia": false,
      // Console and network logs are recorded by the desktop backends only (specs/browser-use.md).
      "Tab.consoleMessages": false,
      "Tab.networkRequests": false,
      "Tab.responseBody": false,
    },
    metadata: {
      provider: "orvlet-cli",
      launchMode: "managed",
      headless: "true",
    },
  };
}
