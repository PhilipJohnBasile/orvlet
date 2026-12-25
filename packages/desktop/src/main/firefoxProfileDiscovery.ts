// Safety note: Firefox profile discovery stays inside Main; profile paths never cross IPC or logs.
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isMacPrivacyAccessError } from "./browserSqliteSnapshot.js";

export interface ParsedFirefoxIni {
  installDefaults: string[];
  profiles: Array<{
    path: string;
    isRelative: boolean;
    isDefault: boolean;
  }>;
}

export function buildStandardFirefoxRootPaths(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): string[] {
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return [join(home, "Library", "Application Support", "Firefox")];
  }
  return [];
}

export function parseFirefoxProfilesIni(text: string): ParsedFirefoxIni {
  const installDefaults: string[] = [];
  const profiles: ParsedFirefoxIni["profiles"] = [];
  let section = "";
  let currentPath: string | null = null;
  let currentRelative = true;
  let currentDefault = false;

  const flushProfile = () => {
    if (section.toLowerCase().startsWith("profile") && currentPath) {
      profiles.push({
        path: currentPath,
        isRelative: currentRelative,
        isDefault: currentDefault,
      });
    }
    currentPath = null;
    currentRelative = true;
    currentDefault = false;
  };

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      flushProfile();
      section = line.slice(1, -1).trim();
      continue;
    }
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (section.toLowerCase().startsWith("install")) {
      if (key === "default" && value) installDefaults.push(value);
    } else if (section.toLowerCase().startsWith("profile")) {
      if (key === "path") currentPath = value;
      else if (key === "isrelative") currentRelative = value !== "0";
      else if (key === "default") currentDefault = value === "1";
    }
  }
  flushProfile();

  return { installDefaults, profiles };
}

function resolveFirefoxSubpath(
  rootDir: string,
  rawPath: string,
  isRelative: boolean,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (!isRelative) {
    return isAbsolute(trimmed) ? resolve(trimmed) : null;
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(resolvedRoot, trimmed);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolvedCandidate;
}

function resolveInstallDefaultDir(
  firefoxRoot: string,
  installDefault: string,
  profiles: ParsedFirefoxIni["profiles"],
): string | null {
  const trimmed = installDefault.trim();
  const matchingProfile = profiles.find((profile) => profile.path.trim() === trimmed);
  if (matchingProfile) {
    return resolveFirefoxSubpath(firefoxRoot, matchingProfile.path, matchingProfile.isRelative);
  }
  return resolveFirefoxSubpath(firefoxRoot, trimmed, !isAbsolute(trimmed));
}

async function statCookiesDb(
  cookieDbPath: string,
  platform: NodeJS.Platform,
  state: { privacyBlocked: boolean },
): Promise<{ path: string; canonicalPath: string } | null> {
  try {
    const info = await stat(cookieDbPath);
    if (!info.isFile()) return null;
    const canonicalPath = await realpath(cookieDbPath).catch(() => resolve(cookieDbPath));
    return { path: cookieDbPath, canonicalPath };
  } catch (error) {
    if (isMacPrivacyAccessError(error, platform)) {
      state.privacyBlocked = true;
    }
    return null;
  }
}

async function collectUniqueCookieDbs(
  dirs: Iterable<string>,
  platform: NodeJS.Platform,
  state: { privacyBlocked: boolean },
): Promise<Array<{ dir: string; path: string; canonicalPath: string }>> {
  const byCanonical = new Map<string, { dir: string; path: string; canonicalPath: string }>();
  for (const dir of dirs) {
    const found = await statCookiesDb(join(dir, "cookies.sqlite"), platform, state);
    if (found && !byCanonical.has(found.canonicalPath)) {
      byCanonical.set(found.canonicalPath, {
        dir,
        path: found.path,
        canonicalPath: found.canonicalPath,
      });
    }
  }
  return [...byCanonical.values()];
}

async function resolveFirefoxCookieDbFromRoot(
  firefoxRoot: string,
  platform: NodeJS.Platform,
  state: { privacyBlocked: boolean; ambiguous: boolean },
): Promise<{ path: string; canonicalPath: string } | null> {
  let ini: ParsedFirefoxIni = { installDefaults: [], profiles: [] };
  let hadProfilesIni = false;
  try {
    const text = await readFile(join(firefoxRoot, "profiles.ini"), "utf8");
    ini = parseFirefoxProfilesIni(text);
    hadProfilesIni = true;
  } catch (error) {
    if (isMacPrivacyAccessError(error, platform)) {
      state.privacyBlocked = true;
    }
  }

  if (ini.installDefaults.length > 0) {
    const installDirs = ini.installDefaults
      .map((installDefault) => resolveInstallDefaultDir(firefoxRoot, installDefault, ini.profiles))
      .filter((dir): dir is string => dir !== null);
    const installMatches = await collectUniqueCookieDbs(installDirs, platform, state);
    if (installMatches.length > 1) {
      state.ambiguous = true;
      return null;
    }
    if (installMatches.length === 1) {
      return installMatches[0]!;
    }
  }

  const explicitDefaults = ini.profiles.filter((profile) => profile.isDefault);
  if (explicitDefaults.length > 0) {
    const defaultDirs = explicitDefaults
      .map((profile) => resolveFirefoxSubpath(firefoxRoot, profile.path, profile.isRelative))
      .filter((dir): dir is string => dir !== null);
    const defaultMatches = await collectUniqueCookieDbs(defaultDirs, platform, state);
    if (defaultMatches.length > 1) {
      state.ambiguous = true;
      return null;
    }
    if (defaultMatches.length === 1) {
      return defaultMatches[0]!;
    }
  }

  const candidateDirs = new Set<string>();
  for (const profile of ini.profiles) {
    const dir = resolveFirefoxSubpath(firefoxRoot, profile.path, profile.isRelative);
    if (dir) candidateDirs.add(dir);
  }
  if (!hadProfilesIni) {
    for (const profilesParent of [join(firefoxRoot, "Profiles"), firefoxRoot]) {
      try {
        for (const entry of await readdir(profilesParent, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name !== "Profiles") {
            candidateDirs.add(join(profilesParent, entry.name));
          }
        }
      } catch (error) {
        if (isMacPrivacyAccessError(error, platform)) {
          state.privacyBlocked = true;
        }
      }
    }
  }

  const available = await collectUniqueCookieDbs(candidateDirs, platform, state);
  if (available.length === 0) return null;
  if (available.length === 1) return available[0]!;

  if (!hadProfilesIni) {
    const defaultRelease = available.filter(({ dir }) => dir.endsWith(".default-release"));
    if (defaultRelease.length === 1) return defaultRelease[0]!;
  }

  state.ambiguous = true;
  return null;
}

export async function resolveFirefoxCookieDatabase(options: {
  env?: NodeJS.ProcessEnv;
  profilePath?: string;
  homeDir?: string;
  platform: NodeJS.Platform;
}): Promise<{ cookieDbPath: string | null; privacyBlocked: boolean; ambiguous: boolean }> {
  const state = { privacyBlocked: false, ambiguous: false };
  if (options.profilePath) {
    if (options.profilePath.endsWith(".sqlite")) {
      const directFile = await statCookiesDb(options.profilePath, options.platform, state);
      return {
        cookieDbPath: directFile?.path ?? null,
        privacyBlocked: state.privacyBlocked,
        ambiguous: false,
      };
    }
    const directInProfile = await statCookiesDb(
      join(options.profilePath, "cookies.sqlite"),
      options.platform,
      state,
    );
    if (directInProfile) {
      return {
        cookieDbPath: directInProfile.path,
        privacyBlocked: state.privacyBlocked,
        ambiguous: false,
      };
    }
    const fromRoot = await resolveFirefoxCookieDbFromRoot(
      options.profilePath,
      options.platform,
      state,
    );
    return {
      cookieDbPath: fromRoot?.path ?? null,
      privacyBlocked: state.privacyBlocked,
      ambiguous: state.ambiguous,
    };
  }

  const foundByCanonical = new Map<string, string>();
  for (const root of buildStandardFirefoxRootPaths({
    env: options.env,
    homeDir: options.homeDir,
    platform: options.platform,
  })) {
    const found = await resolveFirefoxCookieDbFromRoot(root, options.platform, state);
    if (found && !foundByCanonical.has(found.canonicalPath)) {
      foundByCanonical.set(found.canonicalPath, found.path);
    }
  }
  if (state.ambiguous || foundByCanonical.size > 1) {
    return { cookieDbPath: null, privacyBlocked: false, ambiguous: true };
  }
  if (foundByCanonical.size === 1) {
    return {
      cookieDbPath: [...foundByCanonical.values()][0]!,
      privacyBlocked: false,
      ambiguous: false,
    };
  }
  return {
    cookieDbPath: null,
    privacyBlocked: state.privacyBlocked,
    ambiguous: false,
  };
}
