import { homedir } from "node:os";
import { join } from "node:path";

const USER_DATA_ARGUMENT_PATTERN = /--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/g;

export type ChromeBrowserKind =
  | "chrome"
  | "chrome-beta"
  | "chrome-dev"
  | "chrome-canary"
  | "chrome-for-testing"
  | "chromium";

export interface ChromeInstallationCandidate {
  browser: ChromeBrowserKind;
  userDataDir: string;
  executablePaths: string[];
  executablePath?: string;
}

export interface ChromeInstallationPathOptions {
  homeDir?: string;
}

function macProductDirectory(browser: ChromeBrowserKind): string {
  switch (browser) {
    case "chrome":
      return "Chrome";
    case "chrome-beta":
      return "Chrome Beta";
    case "chrome-dev":
      return "Chrome Dev";
    case "chrome-canary":
      return "Chrome Canary";
    case "chrome-for-testing":
      return "Chrome for Testing";
    case "chromium":
      return "Chromium";
  }
}

function macApplicationName(browser: ChromeBrowserKind): string {
  switch (browser) {
    case "chrome":
      return "Google Chrome";
    case "chrome-beta":
      return "Google Chrome Beta";
    case "chrome-dev":
      return "Google Chrome Dev";
    case "chrome-canary":
      return "Google Chrome Canary";
    case "chrome-for-testing":
      return "Google Chrome for Testing";
    case "chromium":
      return "Chromium";
  }
}

export function buildStandardChromeInstallations(
  options: ChromeInstallationPathOptions = {},
): ChromeInstallationCandidate[] {
  const homeDir = options.homeDir ?? homedir();
  const browsers: ChromeBrowserKind[] = [
    "chrome",
    "chrome-beta",
    "chrome-dev",
    "chrome-canary",
    "chrome-for-testing",
    "chromium",
  ];

  return browsers.map((browser) => {
    const productDirectory = macProductDirectory(browser);
    const applicationName = macApplicationName(browser);
    const supportRoot =
      browser === "chromium"
        ? join(homeDir, "Library", "Application Support")
        : join(homeDir, "Library", "Application Support", "Google");
    return {
      browser,
      userDataDir: join(supportRoot, productDirectory),
      executablePaths: [
        join("/Applications", `${applicationName}.app`, "Contents", "MacOS", applicationName),
        join(
          homeDir,
          "Applications",
          `${applicationName}.app`,
          "Contents",
          "MacOS",
          applicationName,
        ),
      ],
    };
  });
}

function parseExecutablePath(commandLine: string): string | undefined {
  const quoted = commandLine.match(/^\s*"([^"]+(?:chrome|chromium)[^"]*)"/i)?.[1];
  if (quoted) return quoted;
  const macApplication = commandLine.match(
    /^\s*(.+?\/(?:Google Chrome(?: Beta| Dev| Canary| for Testing)?|Chromium))(?:\s+--|$)/i,
  )?.[1];
  if (macApplication) return macApplication;
  return commandLine.match(/^\s*(\S*(?:chrome|chromium))(?:\s|$)/i)?.[1];
}

export function isChromeBrowserExecutable(path: string): boolean {
  const executableName = path.replaceAll("\\", "/").split("/").at(-1) ?? path;
  return /^(?:chrome|chromium|chromium-browser|google-chrome(?:-stable|-beta|-unstable|-canary)?|Google Chrome(?: Beta| Dev| Canary| for Testing)?)$/i.test(
    executableName,
  );
}

export function parseRunningChromeExecutablePaths(commandLines: string[]): string[] {
  const executablePaths: string[] = [];
  const seen = new Set<string>();
  for (const commandLine of commandLines) {
    const executablePath = parseExecutablePath(commandLine);
    if (!executablePath || !isChromeBrowserExecutable(executablePath)) continue;
    const normalized = executablePath.replaceAll("\\", "/").toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    executablePaths.push(executablePath);
  }
  return executablePaths;
}

function pathsMatch(left: string, right: string): boolean {
  return left.replaceAll("\\", "/").toLowerCase() === right.replaceAll("\\", "/").toLowerCase();
}

function isChromeMainProcessCommandLine(commandLine: string): boolean {
  return !/(?:^|\s)--type(?:=|\s)/i.test(commandLine);
}

export function parseRunningChromeInstallations(
  commandLines: string[],
  fallbackInstallations: ChromeInstallationCandidate[] = [],
): ChromeInstallationCandidate[] {
  const installations: ChromeInstallationCandidate[] = [];
  for (const commandLine of commandLines) {
    const executablePath = parseExecutablePath(commandLine);
    if (!executablePath || !isChromeBrowserExecutable(executablePath)) continue;
    let userDataDirFound = false;
    USER_DATA_ARGUMENT_PATTERN.lastIndex = 0;
    for (const match of commandLine.matchAll(USER_DATA_ARGUMENT_PATTERN)) {
      const userDataDir = match[1] ?? match[2] ?? match[3];
      if (!userDataDir) continue;
      userDataDirFound = true;
      installations.push({
        browser: /chromium/i.test(commandLine) ? "chromium" : "chrome",
        userDataDir,
        executablePaths: [executablePath],
        executablePath,
      });
    }
    if (userDataDirFound || !isChromeMainProcessCommandLine(commandLine)) continue;
    const fallback = fallbackInstallations.find((candidate) =>
      candidate.executablePaths.some((path) => pathsMatch(path, executablePath)),
    );
    if (fallback) {
      // A regular launch carries no --user-data-dir; pair the running executable with its standard profile.
      installations.push({ ...fallback, executablePath });
    }
  }
  return installations;
}
