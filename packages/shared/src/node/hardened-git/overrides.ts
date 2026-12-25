// Per-name overrides for the programs a repository defines by name, and what counts as a program
// the repository names (specs/git-hardening.md, "Per-name overrides" and "What needs trust").
// Pure; no I/O.
import type { ConfigPair, GitConfigEntry, GitConfigScope, RepositoryGitProfile } from "./policy.js";

const REPOSITORY_SCOPES = new Set<GitConfigScope>(["local", "worktree"]);
const USER_SCOPES = new Set<GitConfigScope>(["system", "global", "unknown"]);

export function isRepositoryScope(scope: GitConfigScope): boolean {
  return REPOSITORY_SCOPES.has(scope);
}

function splitKey(key: string): { section: string; name: string | null; variable: string } {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first < 0) return { section: key, name: null, variable: "" };
  if (first === last) return { section: key.slice(0, first), name: null, variable: key.slice(last + 1) };
  return { section: key.slice(0, first), name: key.slice(first + 1, last), variable: key.slice(last + 1) };
}

/**
 * Whether a key names a program Git may run, or turns one on (specs/git-hardening.md, "What needs
 * trust"). Keys are canonical: section and variable lower-case.
 */
export function isExecutingConfigKey(key: string): boolean {
  const { section, name, variable } = splitKey(key);
  switch (section) {
    case "core":
      return name === null && ["hookspath", "fsmonitor", "sshcommand", "askpass", "editor", "pager", "gitproxy", "alternaterefscommand", "worktree"].includes(variable);
    case "hook":
    case "filter":
    case "difftool":
    case "mergetool":
    case "pager":
    case "browser":
    case "man":
    case "guitool":
    case "trace2":
    case "gpg":
      return true;
    case "diff":
      return name === null ? variable === "external" : variable === "command" || variable === "textconv";
    case "merge":
      return name !== null && variable === "driver";
    case "sequence":
      return variable === "editor";
    case "commit":
    case "tag":
      return name === null && variable === "gpgsign";
    case "credential":
      return variable === "helper";
    case "remote":
      return name !== null && (variable === "uploadpack" || variable === "receivepack");
    case "trailer":
      return name !== null && (variable === "command" || variable === "cmd");
    case "attr":
      return variable === "tree";
    case "gc":
      return variable === "recentobjectshook";
    case "interactive":
      return variable === "difffilter";
    case "imap":
      return variable === "tunnel";
    default:
      return false;
  }
}

/**
 * Whether an entry names a program by its key, or by its value: `submodule.<name>.update = !command`
 * runs the command on `submodule update`, and an `alias.<name> = !command` runs it for `git <name>`
 * whenever `<name>` is not a built-in command (for example `git lfs` without git-lfs installed).
 */
export function isExecutingEntry(entry: Pick<GitConfigEntry, "key" | "value">): boolean {
  if (isExecutingConfigKey(entry.key)) return true;
  const { section, name, variable } = splitKey(entry.key);
  const shell = (entry.value ?? "").trimStart().startsWith("!");
  if (section === "submodule" && name !== null && variable === "update") return shell;
  if (section === "alias") return shell;
  return false;
}

/** The neutral textconv program: it prints the file as it is (an empty value would make `blame` fail). */
export const NEUTRAL_TEXTCONV = "/bin/cat";

function hasSameUserValue(profile: RepositoryGitProfile, entry: GitConfigEntry): boolean {
  return profile.entries.some(
    (candidate) => USER_SCOPES.has(candidate.scope) && candidate.key === entry.key && candidate.value === entry.value,
  );
}

/**
 * Per-name overrides for the programs a repository defines by name (filters, config hooks, merge
 * drivers, trailer commands, diff drivers and their textconv, `!` update commands and `!` aliases).
 * A local key identical to the user's own key is kept.
 */
export function perNameOverrides(profile: RepositoryGitProfile): ConfigPair[] {
  const pairs: ConfigPair[] = [];
  const seen = new Set<string>();
  const add = (key: string, value: string) => {
    const id = `${key}\0${value}`;
    if (seen.has(id)) return;
    seen.add(id);
    pairs.push([key, value]);
  };
  for (const entry of profile.entries) {
    if (!isRepositoryScope(entry.scope)) continue;
    const { section, name, variable } = splitKey(entry.key);
    if (name === null) continue;
    if (section === "hook") {
      add(`hook.${name}.enabled`, "false");
      continue;
    }
    if (hasSameUserValue(profile, entry)) continue;
    if (section === "filter" && ["clean", "smudge", "process"].includes(variable)) add(entry.key, "");
    else if (section === "filter" && variable === "required") add(entry.key, "false");
    else if (section === "merge" && variable === "driver") add(entry.key, "");
    else if (section === "trailer" && (variable === "command" || variable === "cmd")) add(entry.key, "");
    else if (section === "diff" && variable === "command") add(entry.key, "");
    // Commands that start their own diff (range-diff) never get --no-textconv from us.
    else if (section === "diff" && variable === "textconv") {
      add(entry.key, NEUTRAL_TEXTCONV);
      add(`diff.${name}.cachetextconv`, "false");
    } else if (section === "submodule" && variable === "update" && isExecutingEntry(entry)) add(entry.key, "checkout");
  }
  for (const entry of profile.entries) {
    // `alias.<name>` has no subsection; an empty value makes Git refuse the alias instead of running it.
    if (isRepositoryScope(entry.scope) && entry.key.startsWith("alias.") && isExecutingEntry(entry) && !hasSameUserValue(profile, entry)) {
      add(entry.key, "");
    }
  }
  return pairs;
}

/** Git's neutral value for a single-valued program key the repository set (untrusted user action). */
function neutralValue(key: string): string | null {
  const { section, name, variable } = splitKey(key);
  if (section === "core") {
    const values: Record<string, string> = {
      hookspath: "/dev/null",
      sshcommand: "ssh",
      askpass: "",
      editor: "false",
      pager: "cat",
      gitproxy: "",
      alternaterefscommand: "",
      fsmonitor: "false",
    };
    return values[variable] ?? null;
  }
  if (section === "gpg") {
    if (variable !== "program") return name === "ssh" && variable === "defaultkeycommand" ? "" : null;
    return name === "ssh" ? "ssh-keygen" : name === "x509" ? "gpgsm" : "gpg";
  }
  if (section === "diff") return name === null && variable === "external" ? "" : null;
  if (section === "sequence" && variable === "editor") return "false";
  if (section === "pager") return "cat";
  if ((section === "commit" || section === "tag") && variable === "gpgsign") return "false";
  if (section === "remote" && variable === "uploadpack") return "git-upload-pack";
  if (section === "remote" && variable === "receivepack") return "git-receive-pack";
  if (section === "gc" && variable === "recentobjectshook") return "";
  if (section === "interactive" && variable === "difffilter") return "";
  return null;
}

/**
 * Overrides for a `user-action` in a repository the user did not trust: every program key the
 * repository set goes back to the user's own value or to Git's neutral default, and the hooks the
 * repository controls are off.
 */
export function untrustedUserActionOverrides(profile: RepositoryGitProfile): ConfigPair[] {
  const pairs = perNameOverrides(profile);
  const repositoryKeys = new Set(
    profile.entries.filter((entry) => isRepositoryScope(entry.scope) && isExecutingEntry(entry)).map((entry) => entry.key),
  );
  const userValues = (key: string) =>
    profile.entries.filter((entry) => USER_SCOPES.has(entry.scope) && entry.key === key).map((entry) => entry.value ?? "true");
  for (const key of repositoryKeys) {
    const { section, variable } = splitKey(key);
    if (section === "hook" || section === "filter" || section === "trailer" || (section === "merge" && variable === "driver")) continue;
    if (section === "diff" && (variable === "command" || variable === "textconv")) continue;
    if (section === "submodule" || section === "alias") continue;
    if (section === "credential" && variable === "helper") {
      pairs.push([key, ""]);
      for (const value of userValues(key)) pairs.push([key, value]);
      continue;
    }
    const user = userValues(key);
    if (user.length > 0) {
      pairs.push([key, user[user.length - 1]!]);
      continue;
    }
    const neutral = neutralValue(key);
    if (neutral !== null) pairs.push([key, neutral]);
  }
  if (!repositoryKeys.has("core.hookspath")) {
    const userHooksPath = userValues("core.hookspath").at(-1);
    // The repository's own hooks folder runs unless the user's hooks path is absolute (a relative one
    // resolves inside the repository, so it is the repository's too).
    if (!userHooksPath || !userHooksPath.startsWith("/")) pairs.push(["core.hooksPath", "/dev/null"]);
  }
  return pairs;
}

