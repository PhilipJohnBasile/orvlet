// Runs one of Orvlet's own processes under the private-state guard on macOS (specs/command-sandbox.md,
// "Private-state guard in Full access"): the Git snapshot of every session, workflow children. The
// profile is `(allow default)` plus the resolved private-state rules and, while offline, the offline
// network rules (a Seatbelt sandbox cannot be nested, so the offline guard does not wrap it again).
import { access, constants, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { CommandSandboxSettings } from "../command-sandbox.js";
import { compileDenyReadRules, denyReadSeatbeltRules } from "../deny-read-rules.js";
import { buildPrivateStateSeatbeltProfile, createPrivateStateRulesCache } from "./private-state-rules.js";
import { SANDBOX_EXEC_PATH, seatbeltCommandPrefix } from "./seatbelt-profile.js";

const RULES = createPrivateStateRulesCache();

/**
 * Compiles `denyRead` entries into macOS Seatbelt deny rules, expanding workspace roots and exact
 * paths to their real paths too (Seatbelt matches resolved paths such as `/private/tmp`).
 */
export async function compileDenyReadSeatbeltRules(
  entries: readonly string[] | undefined,
  options: { workspaceRoots: readonly string[]; homeDir: string },
): Promise<string[]> {
  if (!entries?.length) return [];
  const real = async (path: string) => realpath(path).catch(() => path);
  const rawRoots = options.workspaceRoots.filter(Boolean);
  const roots = [...new Set([...rawRoots, ...(await Promise.all(rawRoots.map(real)))])];
  const compiled = compileDenyReadRules(entries, { workspaceRoots: roots, homeDir: options.homeDir });
  const paths = [...new Set([...compiled.paths, ...(await Promise.all(compiled.paths.map(real)))])];
  return denyReadSeatbeltRules({ ...compiled, paths });
}

/**
 * Keys tried against `projects` and `privateStateGuardOptOuts`, in order: the identity, then (only
 * for a local workspace, where the identity is absent or equals the path) spellings of the
 * workspace path and any path-like key whose real path equals the workspace's real path.
 * Never merges a remote workspace identity by bare filesystem path (AGENTS.md).
 */
export async function resolveCommandSandboxCandidateKeys(
  scope: { workspaceIdentity?: string | null; workspacePath?: string | null; workspaceRoot?: string | null },
  settings: Pick<CommandSandboxSettings, "projects" | "privateStateGuardOptOuts"> | undefined,
): Promise<string[]> {
  const keys: string[] = [];
  const identity = scope.workspaceIdentity?.trim();
  const root = (scope.workspaceRoot ?? scope.workspacePath)?.trim();
  if (identity) keys.push(identity);
  const isLocal = !identity || identity === root;
  if (!isLocal || !root || !isAbsolute(root)) return keys;
  if (!keys.includes(root)) keys.push(root);
  const realRoot = await realpath(root).catch(() => root);
  if (!keys.includes(realRoot)) keys.push(realRoot);
  const knownKeys = new Set([
    ...Object.keys(settings?.projects ?? {}),
    ...Object.keys(settings?.privateStateGuardOptOuts ?? {}),
  ]);
  for (const key of knownKeys) {
    if (keys.includes(key) || !isAbsolute(key)) continue;
    if ((await realpath(key).catch(() => key)) === realRoot) keys.push(key);
  }
  return keys;
}

export interface PrivateStateGuardLaunchOptions {
  /** What is refused when Seatbelt is missing ("Git was not run."). */
  subject: string;
  offline: boolean;
  /** Whether to include Orvlet's private-state deny rules (default true). */
  includePrivateState?: boolean;
  /** Additional SBPL deny rules (for example compiled workspace `denyRead` rules). */
  extraDenyRules?: readonly string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Test seam: overrides `/usr/bin/sandbox-exec` path for missing-Seatbelt verification. */
  sandboxExecPath?: string;
}

/** The launch of `file args` under the guard; unchanged off macOS. Fails closed without Seatbelt. */
export async function privateStateGuardedLaunch(
  file: string,
  args: readonly string[],
  options: PrivateStateGuardLaunchOptions,
): Promise<{ file: string; args: string[] }> {
  if ((options.platform ?? process.platform) !== "darwin") return { file, args: [...args] };
  const includePrivateState = options.includePrivateState !== false;
  const extraDenyRules = options.extraDenyRules ?? [];
  if (!includePrivateState && extraDenyRules.length === 0 && !options.offline) {
    return { file, args: [...args] };
  }
  const sandboxExecPath = options.sandboxExecPath ?? SANDBOX_EXEC_PATH;
  const available = await access(sandboxExecPath, constants.X_OK).then(
    () => true,
    () => false,
  );
  if (!available) {
    if (includePrivateState) {
      throw new Error(
        `The private-state guard is required on this Mac but sandbox-exec is not available; ${options.subject} was not run.`,
      );
    }
    if (extraDenyRules.length > 0) {
      throw new Error(
        `Deny-read rules need sandbox-exec, which is not available on this Mac; ${options.subject} was not run.`,
      );
    }
    throw new Error(
      `Orvlet is working offline and cannot keep ${options.subject} off the network on this system, so it was not run.`,
    );
  }
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME?.trim() || homedir());
  const privateRules = includePrivateState ? await RULES.get(env, home) : [];
  const rules = [...privateRules, ...extraDenyRules];
  return {
    file: sandboxExecPath,
    args: [...seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(rules, { offline: options.offline })), file, ...args],
  };
}
