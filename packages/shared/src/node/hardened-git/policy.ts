// Hardened Git: the configuration and environment every Git process Orvlet starts runs with
// (specs/git-hardening.md). This file is pure: it turns a repository configuration profile and a
// trust level into Git arguments and an environment. It performs no I/O.
import { perNameOverrides, untrustedUserActionOverrides } from "./overrides.js";
import { injectSubcommandFlags, subcommandIndex } from "./subcommand.js";

export { isExecutingConfigKey, isExecutingEntry, isRepositoryScope, perNameOverrides, untrustedUserActionOverrides } from "./overrides.js";

export type GitTrust = "read" | "internal-write" | "user-action";

export type GitConfigScope = "system" | "global" | "local" | "worktree" | "command" | "unknown";

export interface GitConfigEntry {
  scope: GitConfigScope;
  /** Where Git read the entry (`file:<path>`), as `git config --show-origin` prints it. */
  origin: string;
  /** Canonical key: section and variable lower-cased, subsection as written. */
  key: string;
  /** `null` for a boolean key written without a value. */
  value: string | null;
  /** Read from a submodule's own configuration (counts as `local`). */
  submodule?: boolean;
}

/** A file the scan depends on, with its stamp (`missing` when it does not exist). */
export interface WatchedFile {
  path: string;
  stamp: string;
}

/** Every configuration entry Git sees for a working directory, in Git's reading order. */
export interface RepositoryGitProfile {
  entries: readonly GitConfigEntry[];
  /** Every file that could change the entries (configuration, include targets, HEAD, submodules). */
  watched?: readonly WatchedFile[];
  /** False when not every submodule's configuration could be read; reads then ignore submodules. */
  submodulesComplete?: boolean;
  /** Whether the working directory is inside a repository (only then is the profile cached). */
  repository?: boolean;
  /** Where Git found the repository (`rev-parse`, which follows `core.worktree`). */
  locations?: { gitDirectory: string; commonDirectory: string; topLevel: string | null };
}

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

export type ConfigPair = readonly [string, string];

/** Apply the same maintenance policy to the discovery calls made before a trust level is known. */
export const NO_AUTO_MAINTENANCE: readonly ConfigPair[] = [["gc.auto", "0"], ["maintenance.auto", "false"]];

export function gitConfigEnvironment(config: readonly ConfigPair[]): NodeJS.ProcessEnv {
  const values: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(config.length) };
  config.forEach(([key, value], index) => {
    values[`GIT_CONFIG_KEY_${index}`] = key;
    values[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return values;
}

/** Overrides for every trust level. */
export const ALWAYS_CONFIG: readonly ConfigPair[] = [
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["core.alternateRefsCommand", ""],
  ["core.gitProxy", ""],
  ...NO_AUTO_MAINTENANCE,
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
  ["protocol.ext.allow", "never"],
];

/** Extra overrides for `read` and `internal-write`: no program, no network, no signing. */
export const READ_CONFIG: readonly ConfigPair[] = [
  ["core.hooksPath", "/dev/null"],
  ["diff.external", ""],
  ["log.showSignature", "false"],
  ["commit.gpgSign", "false"],
  ["tag.gpgSign", "false"],
  ["gpg.program", "false"],
  ["gpg.openpgp.program", "false"],
  ["gpg.ssh.program", "false"],
  ["gpg.x509.program", "false"],
  ["credential.helper", ""],
  ["core.sshCommand", "false"],
  ["core.askPass", ""],
  ["protocol.allow", "never"],
];

/** Keys Git reads from the environment that the hardening owns; a caller cannot set them. */
const OWNED_ENV_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"];
const OWNED_ENV = new Set(["GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_PAGER"]);

/** Inherited variables a `user-action` keeps: they are the user's own choices, not the repository's. */
const USER_ACTION_INHERITED_GIT_ENV = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_ASKPASS",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

/**
 * Inherited variables every level keeps: where the user's own global and system configuration live.
 * They come from the user's environment, never from a repository, and the scan reads the same files.
 */
export const USER_CONFIG_LOCATION_ENV = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]);

export interface HardenedGitPlanInput {
  args: readonly string[];
  trust: GitTrust;
  profile: RepositoryGitProfile;
  /** `user-action` only: the user trusts this repository's own programs. */
  repositoryTrusted?: boolean;
  /** The environment to start from; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Caller variables (an `undefined` value removes the variable). */
  env?: NodeJS.ProcessEnv;
  /** Caller configuration, applied before the hardening so the hardening wins. */
  extraConfig?: readonly ConfigPair[];
  /** Apply last so a restored global hooks path cannot enable review hooks. */
  suppressHooks?: boolean;
  gitVersion?: GitVersion | null;
}

export interface HardenedGitPlan {
  args: string[];
  env: NodeJS.ProcessEnv;
  config: ConfigPair[];
}

function isLfsCommand(args: readonly string[]): boolean {
  const index = subcommandIndex(args);
  return index >= 0 && args[index] === "lfs";
}

function supportsNoLazyFetch(version: GitVersion | null | undefined): boolean {
  if (!version) return false;
  return version.major > 2 || (version.major === 2 && version.minor >= 44);
}

function configFor(input: HardenedGitPlanInput): ConfigPair[] {
  const config: ConfigPair[] = [...(input.extraConfig ?? []), ...ALWAYS_CONFIG];
  // Not every nested repository could be read: no command enters one (status, diff, commit -a, …).
  if (input.profile.submodulesComplete === false) config.push(["diff.ignoreSubmodules", "all"], ["status.submoduleSummary", "false"]);
  if (input.trust !== "user-action") {
    config.push(...READ_CONFIG, ...perNameOverrides(input.profile));
  } else if (!input.repositoryTrusted) {
    config.push(...untrustedUserActionOverrides(input.profile));
  }
  if (input.suppressHooks) config.push(["core.hooksPath", "/dev/null"]);
  return config;
}

function baseEnvironment(trust: GitTrust, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith("GIT_") && !USER_CONFIG_LOCATION_ENV.has(key) && !(trust === "user-action" && USER_ACTION_INHERITED_GIT_ENV.has(key))) continue;
    env[key] = value;
  }
  return env;
}

function isOwnedEnv(key: string): boolean {
  return OWNED_ENV.has(key) || OWNED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Moves the caller's `-c key=value` options (before the subcommand) into configuration pairs. Git
 * reads argv `-c` after `GIT_CONFIG_COUNT`, so leaving them in argv would let a caller undo the
 * hardening by accident; as pairs they are applied first and the hardening wins.
 */
export function extractArgvConfig(args: readonly string[]): { args: string[]; config: ConfigPair[] } {
  const rest: string[] = [];
  const config: ConfigPair[] = [];
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-c" && index + 1 < args.length) {
      const pair = args[index + 1]!;
      const equals = pair.indexOf("=");
      config.push(equals < 0 ? [pair, "true"] : [pair.slice(0, equals), pair.slice(equals + 1)]);
      index += 1;
      continue;
    }
    if (arg === "-C" && index + 1 < args.length) {
      rest.push(arg, args[index + 1]!);
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) break;
    rest.push(arg);
  }
  return { args: [...rest, ...args.slice(index)], config };
}

/** Builds the argv and environment of one hardened Git call (specs/git-hardening.md). */
export function planHardenedGit(input: HardenedGitPlanInput): HardenedGitPlan {
  const argvConfig = extractArgvConfig(input.args);
  input = { ...input, args: argvConfig.args, extraConfig: [...argvConfig.config, ...(input.extraConfig ?? [])] };
  const env = baseEnvironment(input.trust, input.baseEnv ?? process.env);
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    PAGER: "cat",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
    TERM: "dumb",
    GIT_TRACE2: "0",
    GIT_TRACE2_EVENT: "0",
    GIT_TRACE2_PERF: "0",
  });
  if (input.trust !== "user-action") {
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      // git-lfs runs `git var GIT_ATTR_SYSTEM` and fails when it is unset, so `git lfs …` keeps the
      // system attributes file (an administrator's file, not the repository's).
      ...(isLfsCommand(input.args) ? {} : { GIT_ATTR_NOSYSTEM: "1" }),
      GIT_EDITOR: "false",
      GIT_SEQUENCE_EDITOR: "false",
    });
  }
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (isOwnedEnv(key)) continue;
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  if (input.trust !== "user-action") env.GIT_CONFIG_NOSYSTEM = "1";
  const config = configFor(input);
  env.GIT_PAGER = "cat";
  Object.assign(env, gitConfigEnvironment(config));
  const globalArgs = ["--no-pager", "--no-optional-locks", ...(supportsNoLazyFetch(input.gitVersion) ? ["--no-lazy-fetch"] : [])];
  const args = [
    ...globalArgs,
    ...injectSubcommandFlags(input.args, {
      trust: input.trust,
      ignoreSubmodules: input.profile.submodulesComplete === false,
    }),
  ];
  return { args, env, config };
}
