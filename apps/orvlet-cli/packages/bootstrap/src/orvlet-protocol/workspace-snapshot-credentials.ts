import { isSecretFilePath } from "@orvlet/shared/secret-file-paths";
import { homedir } from "node:os";
import type { GitConfigEntry } from "@orvlet/shared/node/hardened-git";

/**
 * Untracked files a snapshot never stores, even when nothing ignores them
 * (specs/trajectory-time-travel-row3408.md, "What a capture never stores"): their
 * names say they hold credentials. Matched on the last path segment (case-insensitive) or, for
 * well-known credential folders, on the last two.
 */
const CREDENTIAL_NAMES = new Set([
  ".env",
  ".envrc",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  ".htpasswd",
  "credentials",
  "credentials.json",
  "client_secret.json",
  "kubeconfig",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_ecdsa_sk",
  "id_ed25519_sk",
]);

/** `.env` variants that are templates by convention and hold no values. */
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults"]);

const CREDENTIAL_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".ppk", ".asc", ".gpg", ".kdbx", ".tfvars", ".tfstate"];

/** Folder/file pairs of cloud and tool credential stores. */
const CREDENTIAL_PAIRS = new Set([
  ".aws/credentials",
  ".aws/config",
  ".azure/accesstokens.json",
  ".azure/msal_token_cache.json",
  ".docker/config.json",
  ".kube/config",
  ".ssh/config",
  "gcloud/application_default_credentials.json",
  "gcloud/credentials.db",
  "gcloud/access_tokens.db",
  ".config/gh/hosts.yml",
]);

export function looksLikeCredentialFile(path: string): boolean {
  if (isSecretFilePath(path)) return true;
  const parts = path.toLowerCase().split("/").filter(Boolean);
  const name = parts.at(-1) ?? "";
  if (CREDENTIAL_NAMES.has(name)) return true;
  if (name.startsWith(".env.") && !ENV_TEMPLATES.has(name)) return true;
  if (/^service[-_]?account.*\.json$/u.test(name)) return true;
  if (CREDENTIAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  return parts.length >= 2 && CREDENTIAL_PAIRS.has(`${parts.at(-2)}/${name}`);
}

/**
 * The user's own `core.excludesFile`, when it comes from their global (or XDG) configuration and the
 * repository does not set its own. Snapshot calls run with `GIT_CONFIG_GLOBAL=/dev/null`, so Git
 * would not see it: the caller passes it explicitly. `entries` is the hardened helper's scan of the
 * full configuration (system, global with its includes and includeIf, local, worktree), which runs
 * no program. Returns undefined when nothing needs passing; throws when the value cannot be resolved
 * the way Git resolves it (the snapshot is then refused, never taken without the user's ignores).
 */
export function userExcludesFile(entries: readonly GitConfigEntry[], home: string = homedir()): string | undefined {
  let effective: GitConfigEntry | undefined;
  for (const entry of entries) {
    if (entry.submodule || entry.key.toLowerCase() !== "core.excludesfile") continue;
    effective = entry;
  }
  if (!effective || (effective.scope !== "global" && effective.scope !== "system")) return undefined;
  const value = effective.value ?? "";
  if (value === "") return undefined;
  if (value === "~" || value.startsWith("~/")) return `${home}${value.slice(1)}`;
  if (value.startsWith("~") || value.startsWith("%(prefix)")) {
    throw new Error(`core.excludesFile is set to a path Orvlet cannot resolve safely (${value.split("/")[0]}).`);
  }
  // A relative path is read from the work tree's top folder, where every snapshot call runs.
  return value;
}
