import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  buildStandardChromeInstallations,
  parseRunningChromeInstallations,
  type ChromeBrowserKind,
  type ChromeInstallationCandidate,
  type ChromeInstallationPathOptions,
} from "./chromeInstallationCandidates.js";
import { readRunningChromeProcessCommandLines } from "./chromeExecutableDiscovery.js";

export {
  buildStandardChromeInstallations,
  parseRunningChromeInstallations,
  type ChromeInstallationCandidate,
} from "./chromeInstallationCandidates.js";
export { resolveChromeExecutablePath } from "./chromeExecutableDiscovery.js";

const PROFILE_DIRECTORY_PATTERN = /^(?:Default|Profile \d+)$/;

export interface ChromeProfileSource {
  browser: ChromeBrowserKind;
  executablePath?: string;
  profileDirectory: string;
  profilePath: string;
  userDataDir: string;
}

export type ChromeProfileDiscoveryResult =
  | { success: true; source: ChromeProfileSource }
  | { success: false; error: "chrome_profile_not_found" | "chrome_profile_ambiguous" };

interface ChromeLocalState {
  profile?: {
    info_cache?: Record<string, unknown>;
    last_used?: string;
  };
}

interface ChromeProfileDiscoveryOptions extends ChromeInstallationPathOptions {
  installations?: ChromeInstallationCandidate[];
  processCommandLines?: string[];
}

function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function resolveFirstExistingPath(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    if (await pathExists(path)) return path;
  }
  return undefined;
}

async function readProfileDirectoryCandidates(userDataDir: string): Promise<{
  lastUsed?: string;
  profiles: string[];
}> {
  let localState: ChromeLocalState = {};
  try {
    localState = JSON.parse(
      await readFile(join(userDataDir, "Local State"), "utf8"),
    ) as ChromeLocalState;
  } catch {
    // If Local State is corrupted or temporarily unreadable, still allow discovering profiles through the directory fallback.
  }

  const names = new Set<string>(Object.keys(localState.profile?.info_cache ?? {}));
  try {
    for (const entry of await readdir(userDataDir, { withFileTypes: true })) {
      if (entry.isDirectory() && PROFILE_DIRECTORY_PATTERN.test(entry.name)) names.add(entry.name);
    }
  } catch {
    return { profiles: [] };
  }

  const profiles: string[] = [];
  for (const name of names) {
    if (await pathExists(join(userDataDir, name))) profiles.push(name);
  }
  return {
    lastUsed: localState.profile?.last_used,
    profiles: profiles.sort((a, b) => a.localeCompare(b)),
  };
}

async function hasImportableProfileData(profilePath: string): Promise<boolean> {
  const candidates = [
    join(profilePath, "Network", "Cookies"),
    join(profilePath, "Cookies"),
    join(profilePath, "Local Storage", "leveldb"),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return true;
  }
  return false;
}

async function filterImportableProfiles(
  userDataDir: string,
  profiles: string[],
): Promise<string[]> {
  const availability = await Promise.all(
    profiles.map(async (profile) => ({
      profile,
      importable: await hasImportableProfileData(join(userDataDir, profile)),
    })),
  );
  return availability.filter(({ importable }) => importable).map(({ profile }) => profile);
}

function selectProfileDirectory(
  profiles: string[],
  lastUsed?: string,
): { profileDirectory?: string; ambiguous: boolean } {
  if (lastUsed && profiles.includes(lastUsed)) {
    return { profileDirectory: lastUsed, ambiguous: false };
  }
  if (profiles.includes("Default")) {
    return { profileDirectory: "Default", ambiguous: false };
  }
  if (profiles.length === 1) {
    return { profileDirectory: profiles[0], ambiguous: false };
  }
  return { ambiguous: profiles.length > 1 };
}

function dedupeInstallations(
  installations: ChromeInstallationCandidate[],
): ChromeInstallationCandidate[] {
  const result: ChromeInstallationCandidate[] = [];
  const seen = new Set<string>();
  for (const installation of installations) {
    const userDataDir = installation.userDataDir.trim();
    if (!userDataDir || seen.has(userDataDir)) continue;
    seen.add(userDataDir);
    result.push({ ...installation, userDataDir });
  }
  return result;
}

export async function discoverChromeProfile(
  options: ChromeProfileDiscoveryOptions = {},
): Promise<ChromeProfileDiscoveryResult> {
  const standardInstallations = options.installations ?? buildStandardChromeInstallations(options);
  const commandLines =
    options.processCommandLines ??
    (options.installations ? [] : await readRunningChromeProcessCommandLines());
  const runningInstallations = parseRunningChromeInstallations(commandLines);
  const installations = dedupeInstallations([...runningInstallations, ...standardInstallations]);

  for (const installation of installations) {
    if (!(await pathExists(installation.userDataDir))) continue;
    const { lastUsed, profiles } = await readProfileDirectoryCandidates(installation.userDataDir);
    // Skip profiles without cookies or LocalStorage so an empty Default does not hide a real profile.
    const importableProfiles = await filterImportableProfiles(installation.userDataDir, profiles);
    if (importableProfiles.length === 0) continue;
    const selected = selectProfileDirectory(importableProfiles, lastUsed);
    if (selected.ambiguous) return { success: false, error: "chrome_profile_ambiguous" };
    if (!selected.profileDirectory) continue;
    const executablePath =
      installation.executablePath ?? (await resolveFirstExistingPath(installation.executablePaths));
    return {
      success: true,
      source: {
        browser: installation.browser,
        executablePath,
        profileDirectory: selected.profileDirectory,
        profilePath: join(installation.userDataDir, selected.profileDirectory),
        userDataDir: installation.userDataDir,
      },
    };
  }
  return { success: false, error: "chrome_profile_not_found" };
}
