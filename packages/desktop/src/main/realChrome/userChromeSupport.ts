import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
} from "@orvlet/shared";

/** Small helpers of the user's Chrome backend (specs/browser-use.md, "Your Chrome"). */

export type PartialResult = Omit<BrowserCommandResult, "elapsedMs">;

export const UNSUPPORTED_USER_CHROME_COMMANDS = new Set<BrowserCommand["method"]>([
  "browserVisibilityGet",
  "browserVisibilitySet",
  "browserViewportSet",
  "browserViewportReset",
  "recordingStart",
  "recordingStatus",
  "recordingCancel",
  "claimTab",
  // Credential fill needs Orvlet's masked prompt (specs/browser-credential-fill-v153-row1376.md).
  "requestCredentialFill",
]);

export function unsupported(method: string): PartialResult {
  return {
    ok: false,
    error: {
      code: "capability_unsupported",
      message:
        method === "requestCredentialFill"
          ? "Credential fill is available only in the Orvlet browser."
          : `Browser command '${method}' is not available in your Chrome`,
      sideEffect: "none",
    },
  };
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function delay(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Discovery descriptor: type `cdp`, preferred over the in-app browser while connected. */
export function buildUserChromeDescriptor(
  browserId: string,
  generation: number,
  type: "cdp" | "extension" = "cdp",
): BrowserBackendDescriptor {
  return {
    id: browserId,
    generation,
    type,
    name: "Your Chrome",
    capabilities: { browser: [], tab: [] },
    apiSupportOverrides: {
      "BrowserUser.claimTab": false,
      "BrowserUser.history": false,
      "Tab.setViewportSize": false,
      "PlaywrightAPI.waitForEvent": false,
      "PlaywrightDownload.path": false,
      "PlaywrightFileChooser.setFiles": false,
      "PlaywrightLocator.downloadMedia": false,
      "CUAAPI.downloadMedia": false,
      "DomCUAAPI.downloadMedia": false,
    },
    metadata: {
      provider: "orvlet-desktop-chrome",
      userChrome: "true",
      preferred: "true",
      ...(type === "extension" ? { userChromeExtension: "true" } : {}),
    },
  };
}
