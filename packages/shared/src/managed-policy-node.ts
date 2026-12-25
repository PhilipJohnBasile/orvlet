import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { managedFileOverride, isPackagedOrvletInstall } from "./managed-file-override.js";
import {
  WINDOWS_POLICY_KEY,
  WINDOWS_POLICY_VALUE,
  buildWindowsRegistryReadEncodedCommand,
  managedPolicyRegistryConflictError,
  parseRegQueryPolicy,
  parseWindowsRegistryRead,
  splitWindowsPolicyKey,
} from "./managed-policy-windows.js";
import { windowsPowerShellPath, windowsSystem32Tool } from "./windows-system-tools.js";
import { MANAGED_REQUIREMENTS_FILE_ENV, MANAGED_REQUIREMENTS_FILE_NAME } from "./managed-requirements.js";
import {
  MANAGED_POLICY_PREFERENCE_DOMAIN,
  MANAGED_PREFERENCES_DIR,
  MANAGED_PREFERENCES_DIR_ENV,
  MANAGED_SETTINGS_FILE_NAME,
  managedDocumentsFromProfile,
  managedPolicyConflictError,
} from "./managed-policy.js";

/**
 * Reading the administrator's policy from its sources (specs/managed-policy.md, "Sources"):
 * two JSON files, or a device-level macOS configuration profile for `dev.orvlet.app`. User-level
 * profiles are never read. A profile together with either file is refused (fail closed), because
 * Orvlet does not merge policy sources.
 */

export const MANAGED_SETTINGS_FILE_ENV = "ORVLET_MANAGED_POLICY_FILE";

type Platform = NodeJS.Platform;

function candidateFiles(name: string, envName: string, env: NodeJS.ProcessEnv, platform: Platform, packaged: boolean): string[] {
  const override = managedFileOverride(env, envName, packaged);
  if (override) return [override];
  // Paths use the target platform's separators, whatever the host (the platform is a parameter).
  if (platform === "darwin") return [posix.join("/Library/Application Support/Orvlet", name), posix.join("/etc/orvlet", name)];
  // Orvlet is a macOS app; a Linux remote host's agent reads /etc/orvlet, and a Windows agent ProgramData.
  if (platform === "win32") return [win32.join(env.ProgramData || "C:\\ProgramData", "Orvlet", name)];
  return [posix.join("/etc/orvlet", name)];
}

export function managedSettingsCandidatePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: Platform = process.platform,
  packaged: boolean = isPackagedOrvletInstall(),
): string[] {
  const paths = candidateFiles(MANAGED_SETTINGS_FILE_NAME, MANAGED_SETTINGS_FILE_ENV, env, platform, packaged);
  return !managedFileOverride(env, MANAGED_SETTINGS_FILE_ENV, packaged) && platform === "linux"
    ? [...paths, posix.join("/etc/opt/orvlet", MANAGED_SETTINGS_FILE_NAME)]
    : paths;
}

export function managedRequirementsFilePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: Platform = process.platform,
  packaged: boolean = isPackagedOrvletInstall(),
): string[] {
  return candidateFiles(MANAGED_REQUIREMENTS_FILE_NAME, MANAGED_REQUIREMENTS_FILE_ENV, env, platform, packaged);
}

/** The device-level profile payload file, on macOS only. */
export function managedProfilePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: Platform = process.platform,
  packaged: boolean = isPackagedOrvletInstall(),
): string | undefined {
  if (platform !== "darwin") return undefined;
  const dir = managedFileOverride(env, MANAGED_PREFERENCES_DIR_ENV, packaged) ?? MANAGED_PREFERENCES_DIR;
  return join(dir, `${MANAGED_POLICY_PREFERENCE_DOMAIN}.plist`);
}

export interface ManagedSourceText {
  path: string;
  /** The JSON text of the document. */
  text?: string;
  error?: string;
}

export interface ManagedPolicySources {
  kind: "none" | "files" | "profile" | "refused";
  settings?: ManagedSourceText;
  requirements?: ManagedSourceText;
  /** The profile file, when one is installed. */
  profilePath?: string;
  /** Why the policy was refused (conflict, or an unreadable profile). Absent otherwise. */
  refusal?: string;
  /** SHA-256 over the source texts: what `orvlet policy show` prints and the Host records. */
  fingerprint: string;
}

interface RawInputs {
  profile?: { path: string; json?: string; error?: string };
  /** A Windows machine-policy registry value (the same payload shape as a profile). */
  registry?: { path: string; json?: string; error?: string };
  settings?: { path: string; text?: string; error?: string };
  requirements?: { path: string; text?: string; error?: string };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function fingerprintOf(parts: (string | undefined)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part ?? ""}\0`);
  return hash.digest("hex");
}

function evaluate(raw: RawInputs): ManagedPolicySources {
  if (raw.registry && !raw.profile) {
    const registryPath = raw.registry.path;
    const filePathsForRegistry = [raw.settings?.path, raw.requirements?.path].filter((path): path is string => Boolean(path));
    const fingerprint = fingerprintOf([raw.registry.json, raw.settings?.text, raw.requirements?.text, raw.registry.error, raw.settings?.error, raw.requirements?.error]);
    if (filePathsForRegistry.length > 0) {
      return { kind: "refused", profilePath: registryPath, settings: raw.settings, requirements: raw.requirements, refusal: managedPolicyRegistryConflictError(filePathsForRegistry), fingerprint };
    }
    if (raw.registry.error || raw.registry.json === undefined) {
      return { kind: "refused", profilePath: registryPath, refusal: raw.registry.error ?? "The registry policy could not be read.", fingerprint };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.registry.json);
    } catch {
      return { kind: "refused", profilePath: registryPath, refusal: "The registry policy value is not valid JSON.", fingerprint };
    }
    const documents = managedDocumentsFromProfile(payload);
    if (!documents.ok) return { kind: "refused", profilePath: registryPath, refusal: documents.error.replace("configuration profile payload", "registry policy"), fingerprint };
    return {
      kind: "profile",
      profilePath: registryPath,
      settings: documents.settings === undefined ? undefined : { path: registryPath, text: documents.settings },
      requirements: documents.requirements === undefined ? undefined : { path: registryPath, text: documents.requirements },
      fingerprint,
    };
  }
  const fingerprint = fingerprintOf([raw.profile?.json, raw.settings?.text, raw.requirements?.text, raw.profile?.error, raw.settings?.error, raw.requirements?.error]);
  const filePaths = [raw.settings?.path, raw.requirements?.path].filter((path): path is string => Boolean(path));
  if (raw.profile) {
    if (filePaths.length > 0) {
      return { kind: "refused", profilePath: raw.profile.path, settings: raw.settings, requirements: raw.requirements, refusal: managedPolicyConflictError(raw.profile.path, filePaths), fingerprint };
    }
    if (raw.profile.error || raw.profile.json === undefined) {
      return { kind: "refused", profilePath: raw.profile.path, refusal: raw.profile.error ?? "The configuration profile could not be read.", fingerprint };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.profile.json);
    } catch {
      return { kind: "refused", profilePath: raw.profile.path, refusal: "The configuration profile payload is not valid.", fingerprint };
    }
    const documents = managedDocumentsFromProfile(payload);
    if (!documents.ok) return { kind: "refused", profilePath: raw.profile.path, refusal: documents.error, fingerprint };
    return {
      kind: "profile",
      profilePath: raw.profile.path,
      settings: documents.settings === undefined ? undefined : { path: raw.profile.path, text: documents.settings },
      requirements: documents.requirements === undefined ? undefined : { path: raw.profile.path, text: documents.requirements },
      fingerprint,
    };
  }
  if (!raw.settings && !raw.requirements) return { kind: "none", fingerprint };
  return { kind: "files", settings: raw.settings, requirements: raw.requirements, fingerprint };
}

function plutilJson(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path], { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }, (error, stdout) =>
      error ? reject(error) : resolvePromise(stdout),
    );
  });
}

async function readFirstAsync(paths: string[]): Promise<{ path: string; text?: string; error?: string } | undefined> {
  for (const path of paths) {
    try {
      return { path, text: await readFile(path, "utf8") };
    } catch (error) {
      if (isMissing(error)) continue;
      return { path, error: "The managed policy file could not be read." };
    }
  }
  return undefined;
}

function readFirstSync(paths: string[]): { path: string; text?: string; error?: string } | undefined {
  for (const path of paths) {
    try {
      return { path, text: readFileSync(path, "utf8") };
    } catch (error) {
      if (isMissing(error)) continue;
      return { path, error: "The managed policy file could not be read." };
    }
  }
  return undefined;
}

export interface ManagedPolicyReadOptions {
  env?: NodeJS.ProcessEnv;
  platform?: Platform;
  packaged?: boolean;
  /** Test seam: returns `reg query` stdout for the machine policy key, or undefined when the key is absent. */
  registryQuery?: () => string | undefined;
  /**
   * Test option (code only, never from the environment): the registry key to read instead of
   * `HKLM\SOFTWARE\Policies\Orvlet`, `HKLM\...` or `HKCU\...`, so live tests can use a throwaway
   * user key. Any other form is refused.
   */
  registryKey?: string;
}

/**
 * Windows only: the `Policy` REG_SZ value under the machine policy key (specs/managed-policy.md,
 * "Windows"). A local `reg query` tells whether the value exists; an existing value is then read
 * exactly through the .NET registry API, because `reg query` prints text in the OEM code page and
 * splits values with line breaks. Local only, no network. Fails closed when an existing value cannot
 * be read exactly.
 */
function readRegistryPolicy(options: ManagedPolicyReadOptions, platform: Platform): RawInputs["registry"] {
  if (platform !== "win32") return undefined;
  const key = options.registryKey ?? WINDOWS_POLICY_KEY;
  const path = `${key}\\${WINDOWS_POLICY_VALUE}`;
  if (options.registryQuery) {
    let stdout: string | undefined;
    try {
      stdout = options.registryQuery();
    } catch {
      return undefined;
    }
    if (stdout === undefined) return undefined;
    const parsed = parseRegQueryPolicy(stdout);
    return parsed.ok ? { path, json: parsed.json } : { path, error: parsed.error };
  }
  const split = splitWindowsPolicyKey(key);
  if (!split) return { path, error: "The registry policy key is not a valid HKLM or HKCU key." };
  try {
    execFileSync(windowsSystem32Tool("reg.exe"), ["query", key, "/v", WINDOWS_POLICY_VALUE], {
      timeout: 10_000,
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });
  } catch {
    return undefined; // `reg query` exits nonzero when the key or value does not exist.
  }
  let stdout: string;
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ORVLET_POLICY_HIVE: split.hive, ORVLET_POLICY_SUBKEY: split.subkey };
    delete env.PSModulePath;
    delete env.PSMODULEPATH;
    stdout = execFileSync(
      windowsPowerShellPath(),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", buildWindowsRegistryReadEncodedCommand()],
      { timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env, maxBuffer: 8 * 1024 * 1024 },
    ).toString("utf8");
  } catch {
    return { path, error: `The ${WINDOWS_POLICY_VALUE} registry value exists but could not be read exactly.` };
  }
  const read = parseWindowsRegistryRead(stdout);
  if (!read.present) return undefined; // Removed between the two reads.
  return read.ok ? { path, json: read.json } : { path, error: read.error };
}

export async function readManagedPolicySources(options: ManagedPolicyReadOptions = {}): Promise<ManagedPolicySources> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const packaged = options.packaged ?? isPackagedOrvletInstall();
  const raw: RawInputs = {};
  const profilePath = managedProfilePath(env, platform, packaged);
  if (profilePath) {
    try {
      raw.profile = { path: profilePath, json: await plutilJson(profilePath) };
    } catch {
      // plutil reports a missing file with a nonzero exit; distinguish by looking at the file.
      const present = await readFile(profilePath).then(() => true, (readError) => !isMissing(readError));
      if (present) raw.profile = { path: profilePath, error: "The configuration profile could not be read." };
    }
  }
  raw.settings = await readFirstAsync(managedSettingsCandidatePaths(env, platform, packaged));
  raw.requirements = await readFirstAsync(managedRequirementsFilePaths(env, platform, packaged));
  raw.registry = readRegistryPolicy(options, platform);
  return evaluate(raw);
}

export function readManagedPolicySourcesSync(options: ManagedPolicyReadOptions = {}): ManagedPolicySources {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const packaged = options.packaged ?? isPackagedOrvletInstall();
  const raw: RawInputs = {};
  const profilePath = managedProfilePath(env, platform, packaged);
  if (profilePath) {
    try {
      const json = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", profilePath], { maxBuffer: 4 * 1024 * 1024, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");
      raw.profile = { path: profilePath, json };
    } catch {
      let present = true;
      try {
        readFileSync(profilePath);
      } catch (readError) {
        present = !isMissing(readError);
      }
      if (present) raw.profile = { path: profilePath, error: "The configuration profile could not be read." };
    }
  }
  raw.settings = readFirstSync(managedSettingsCandidatePaths(env, platform, packaged));
  raw.requirements = readFirstSync(managedRequirementsFilePaths(env, platform, packaged));
  raw.registry = readRegistryPolicy(options, platform);
  return evaluate(raw);
}
