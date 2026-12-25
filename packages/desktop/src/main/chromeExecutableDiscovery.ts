import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  buildStandardChromeInstallations,
  isChromeBrowserExecutable,
  parseRunningChromeExecutablePaths,
  type ChromeInstallationCandidate,
  type ChromeInstallationPathOptions,
} from "./chromeInstallationCandidates.js";

const DISCOVERY_COMMAND_TIMEOUT_MS = 3_000;

interface ChromeExecutableDiscoveryOptions extends ChromeInstallationPathOptions {
  env?: NodeJS.ProcessEnv;
  installations?: ChromeInstallationCandidate[];
  processCommandLines?: string[];
  /** Tests can be injected by the operating system registration/The index analyzes executable documents to avoid depending on the host environment. */
  registeredExecutablePaths?: string[];
}

function execFileText(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        timeout: DISCOVERY_COMMAND_TIMEOUT_MS,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function uniquePaths(paths: Array<string | undefined>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const normalized = path?.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export async function readRunningChromeProcessCommandLines(): Promise<string[]> {
  try {
    return (await execFileText("ps", ["-axo", "command="]))
      .split(/\r?\n/)
      .filter((line) => /(?:chrome|chromium)/i.test(line));
  } catch {
    // When the process sheet is restricted by the system policy, it should continue to use the registration information and the standard directory, not to block imports.
    return [];
  }
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const details = await stat(path);
    if (!details.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveFirstExecutable(paths: Array<string | undefined>): Promise<string | null> {
  for (const executablePath of uniquePaths(paths)) {
    if (!isChromeBrowserExecutable(executablePath)) continue;
    if (await isExecutableFile(executablePath)) return executablePath;
  }
  return null;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

async function readMacRegisteredChromeExecutablePaths(): Promise<string[]> {
  const bundleIds = [
    "com.google.Chrome",
    "com.google.Chrome.beta",
    "com.google.Chrome.dev",
    "com.google.Chrome.canary",
    "com.google.Chrome.forTesting",
    "org.chromium.Chromium",
  ];
  try {
    const output = await execFileText("mdfind", [
      bundleIds.map((bundleId) => `kMDItemCFBundleIdentifier == '${bundleId}'`).join(" || "),
    ]);
    const executablePaths: string[] = [];
    for (const appPath of output.split(/\r?\n/).filter(Boolean)) {
      try {
        const executableDirectory = join(appPath, "Contents", "MacOS");
        for (const entry of await readdir(executableDirectory, {
          withFileTypes: true,
        })) {
          if ((entry.isFile() || entry.isSymbolicLink()) && isChromeBrowserExecutable(entry.name)) {
            executablePaths.push(join(executableDirectory, entry.name));
          }
        }
      } catch {
        // Spotlight The index may contain deleted applications; ignore the outdated records and continue to check the other candidates.
      }
    }
    return uniquePaths(executablePaths);
  } catch {
    // Spotlight When disabled or restricted by system policies, the operating processes and standard directory will continue to be used.
    return [];
  }
}

export async function resolveChromeExecutablePath(
  options: ChromeExecutableDiscoveryOptions = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const commandLines =
    options.processCommandLines ??
    (options.installations ? [] : await readRunningChromeProcessCommandLines());
  const directlyDiscovered = await resolveFirstExecutable([
    stripMatchingQuotes(env.CHROME_PATH ?? ""),
    stripMatchingQuotes(env.CHROME_EXECUTABLE ?? ""),
    ...parseRunningChromeExecutablePaths(commandLines),
  ]);
  if (directlyDiscovered) return directlyDiscovered;

  const registered = await resolveFirstExecutable(
    options.registeredExecutablePaths ?? (await readMacRegisteredChromeExecutablePaths()),
  );
  if (registered) return registered;

  const installations = options.installations ?? buildStandardChromeInstallations(options);
  return resolveFirstExecutable(
    installations.flatMap((installation) => [
      installation.executablePath,
      ...installation.executablePaths,
    ]),
  );
}
