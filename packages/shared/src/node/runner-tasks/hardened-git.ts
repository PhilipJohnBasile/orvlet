// Hardened Git for runner tasks (specs/cloud-runner-sessions.md, "Git calls"), following the
// SAFE_GIT_CONFIG / gitEnv pattern of apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/
// workspace-snapshot.ts: no hooks, fsmonitor, filters, credential helpers, network protocols or
// user/system configuration or attributes, no inherited GIT_* variables, and no filter or diff
// driver from the repository's own configuration (`driverOverrides`).

import { shQuote } from "../runner-environments/scripts.js";

export const SAFE_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.quotePath", "false"],
  ["core.pager", "cat"],
  ["core.alternateRefsCommand", ""],
  ["core.sshCommand", "false"],
  ["submodule.recurse", "false"],
  ["protocol.allow", "never"],
  // Bundles are read through the file transport; nothing else is reachable.
  ["protocol.file.allow", "always"],
  ["credential.helper", ""],
  ["commit.gpgSign", "false"],
  ["tag.gpgSign", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["core.autocrlf", "false"],
  ["core.safecrlf", "false"],
  ["core.attributesFile", "/dev/null"],
];

const FIXED_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  GIT_NO_LAZY_FETCH: "1",
  GIT_LFS_SKIP_SMUDGE: "1",
};

export type GitConfigEntries = ReadonlyArray<readonly [string, string]>;

/**
 * Commands a repository's own configuration (`.git/config` and what it includes) can attach to
 * attributes: filter drivers run by `git add`/`checkout`, diff drivers run by `git diff`.
 */
export const REPO_DRIVER_KEYS = "^(filter|diff)\\..+\\.(clean|smudge|process|textconv|command)$";

/** Overrides that turn off every driver named in `keys` (`git config --name-only --get-regexp`). */
export function driverOverrides(keys: readonly string[]): GitConfigEntries {
  const entries: [string, string][] = [];
  for (const key of keys) {
    if (!new RegExp(REPO_DRIVER_KEYS, "iu").test(key)) continue;
    // An empty filter command means "no filter"; a required filter without one would fail the call.
    // Git runs a textconv with the file as its argument, so `cat` is the identity; an empty
    // external diff command fails instead of running (and every call passes --no-ext-diff).
    entries.push([key, /\.textconv$/iu.test(key) ? "cat" : ""]);
    if (/^filter\./iu.test(key)) entries.push([`${key.slice(0, key.lastIndexOf("."))}.required`, "false"]);
  }
  return entries;
}

function configEnv(extraConfig: GitConfigEntries = []): Record<string, string> {
  const all = [...SAFE_GIT_CONFIG, ...extraConfig];
  const config: Record<string, string> = { GIT_CONFIG_COUNT: String(all.length) };
  all.forEach(([key, value], index) => {
    config[`GIT_CONFIG_KEY_${index}`] = key;
    config[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return config;
}

/**
 * The environment of a local Git call: inherited GIT_* dropped, then the safe configuration,
 * `extraConfig` (the repository's driver overrides) and `extra`.
 */
export function hardenedGitEnv(
  env: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
  extraConfig: GitConfigEntries = [],
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("GIT_")) base[key] = value;
  }
  return { ...base, ...configEnv(extraConfig), ...FIXED_ENV, ...extra };
}

/**
 * For a runner script, run inside the repository after `hardenedGitScriptLines`: appends the
 * overrides of `driverOverrides` for the drivers that repository's configuration names.
 */
export function neutralizeRepoDriversScriptLines(): string[] {
  return [
    "orvlet_n=${GIT_CONFIG_COUNT:-0}",
    `orvlet_keys=$(git config --name-only --get-regexp ${shQuote(REPO_DRIVER_KEYS)} 2>/dev/null || true)`,
    "orvlet_ifs=$IFS",
    "IFS='",
    "'",
    "set -f",
    "for orvlet_key in $orvlet_keys; do",
    "  orvlet_value=",
    "  case $orvlet_key in *.[Tt][Ee][Xx][Tt][Cc][Oo][Nn][Vv]) orvlet_value=cat;; esac",
    '  export "GIT_CONFIG_KEY_$orvlet_n=$orvlet_key" "GIT_CONFIG_VALUE_$orvlet_n=$orvlet_value"',
    "  orvlet_n=$((orvlet_n + 1))",
    '  case $orvlet_key in [Ff][Ii][Ll][Tt][Ee][Rr].*) export "GIT_CONFIG_KEY_$orvlet_n=${orvlet_key%.*}.required" "GIT_CONFIG_VALUE_$orvlet_n=false"; orvlet_n=$((orvlet_n + 1));; esac',
    "done",
    "set +f",
    "IFS=$orvlet_ifs",
    "export GIT_CONFIG_COUNT=$orvlet_n",
  ];
}

/** The same environment for a runner script: `unset` of the usual GIT_* variables, then exports. */
export function hardenedGitScriptLines(): string[] {
  const unset = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_EXEC_PATH",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "GIT_PROXY_COMMAND",
    "GIT_EXTERNAL_DIFF",
  ];
  return [
    `unset ${unset.join(" ")}`,
    ...Object.entries({ ...configEnv(), ...FIXED_ENV }).map(([name, value]) => `export ${name}=${shQuote(value)}`),
  ];
}
