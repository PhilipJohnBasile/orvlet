import { constants, accessSync, existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { BrowserType, ChromiumBrowser } from "playwright-core";

export interface BrowserExecutableResolutionOptions {
  env?: NodeJS.ProcessEnv;
  executablePath?: string;
  platform?: NodeJS.Platform | string;
}

export interface PlaywrightChromiumModule {
  chromium: BrowserType<ChromiumBrowser>;
}

const LINUX_BROWSER_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
];

const MAC_BROWSER_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

function isUsableExecutable(path: string, _platform: NodeJS.Platform | string): boolean {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function validateExplicitBrowserExecutable(
  path: string | undefined,
  platform: NodeJS.Platform | string = process.platform,
): string | undefined {
  if (path === undefined) return undefined;
  if (!isAbsolute(path)) {
    throw new Error(`Browser executable path must be absolute: ${path}`);
  }
  const absolutePath = path;
  if (!isUsableExecutable(absolutePath, platform)) {
    throw new Error(`Browser executable is missing or not executable: ${absolutePath}`);
  }
  return absolutePath;
}

export function resolveInstalledBrowserExecutable(
  playwright: PlaywrightChromiumModule,
  options: BrowserExecutableResolutionOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const explicit = validateExplicitBrowserExecutable(options.executablePath, platform);
  if (explicit) return explicit;

  const playwrightPath = playwright.chromium.executablePath();
  const candidates = [
    ...(playwrightPath ? [playwrightPath] : []),
    // Linux paths serve agents running on a remote Linux host.
    ...(platform === "darwin" ? MAC_BROWSER_PATHS : LINUX_BROWSER_PATHS),
  ];
  const resolved = candidates.find((candidate) => isUsableExecutable(candidate, platform));
  if (resolved) return resolved;

  throw new Error(
    "No installed Chrome or Chromium executable was found. " +
      "Install Chromium or pass --browser-executable <absolute-path>.",
  );
}

export async function loadPlaywrightChromium(): Promise<PlaywrightChromiumModule> {
  // Delayed charging is crucial: Desktop/app-server The route is not enabled CLI headless, It is not possible to start failure due to the lack of external dependence.
  return (await import("playwright-core")) as PlaywrightChromiumModule;
}
