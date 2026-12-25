/**
 * Shell environment policy (specs/shell-environment-policy.md): which variables of the agent
 * process are inherited by the commands, hooks, terminals and stdio MCP servers the agent starts.
 * Secret-looking variables are removed unless the user allowed them by name.
 *
 * This module is pure: no file system or process access.
 */
import { CREDENTIAL_BROKER_SECRET_ENV_PREFIX } from "./credential-broker.js";
import {
  FOUNDATION_MODELS_BASE_URL_ENV,
  FOUNDATION_MODELS_STATE_FILE_ENV,
} from "./foundation-models-endpoint.js";
import { z } from "zod";
import { isSecretName } from "./privacy-filter/secret-patterns.js";

/** Variables `inherit: "core"` keeps (a pattern list; `LC_*` covers every locale variable). */
export const CORE_ENVIRONMENT_VARIABLE_PATTERNS = [
  "HOME",
  "LOGNAME",
  "USER",
  "USERNAME",
  "PATH",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_*",
  "TERM",
  "COLORTERM",
  "TZ",
] as const;

const ENV_PATTERN = /^[A-Za-z0-9_*?]{1,128}$/u;
const MAX_PATTERNS = 100;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const RESERVED_SET_NAME =
  /^(?:ORVLET_|ELECTRON_)|^(?:NODE_CHANNEL_FD|NODE_CHANNEL_SERIALIZATION_MODE|NODE_UNIQUE_ID)$/iu;
const PROTOTYPE_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const bytes = (value: string): number => new TextEncoder().encode(value).length;

export const shellEnvironmentSetNameSchema = z
  .string()
  .refine(
    (name) => ENV_NAME.test(name) && !RESERVED_SET_NAME.test(name) && !PROTOTYPE_NAMES.has(name),
    {
      message:
        "Use a shell variable name of at most 128 characters; runtime control names are reserved.",
    },
  );
const literalEnvironmentRecordSchema = z
  .record(
    shellEnvironmentSetNameSchema,
    z.string().refine((value) => !value.includes("\0") && bytes(value) <= 8192, {
      message: "A value must contain no NUL and be at most 8 KiB of UTF-8 text.",
    }),
  )
  .refine(
    (values) =>
      Object.keys(values).length <= 100 &&
      Object.entries(values).reduce(
        (total, [name, value]) => total + bytes(name) + bytes(value),
        0,
      ) <= 65536,
    { message: "Set at most 100 variables with at most 64 KiB of combined names and values." },
  );

export const shellEnvironmentSetSchema = z.preprocess((value, context) => {
  if (
    value &&
    typeof value === "object" &&
    Object.keys(value).some((key) => PROTOTYPE_NAMES.has(key))
  ) {
    context.addIssue({
      code: "custom",
      message: "Prototype-sensitive variable names are reserved.",
    });
    return z.NEVER;
  }
  return value;
}, literalEnvironmentRecordSchema);

export interface ShellEnvironmentSetEntry {
  name: string;
  value: string;
}

/** Validates editor rows without echoing literal values in an error. */
export function parseShellEnvironmentSetEntries(entries: readonly ShellEnvironmentSetEntry[]): {
  values: Record<string, string>;
  error?: string;
} {
  const names = new Set<string>();
  for (const entry of entries) {
    if (!shellEnvironmentSetNameSchema.safeParse(entry.name).success) {
      return {
        values: {},
        error:
          "Use names containing letters, digits and _, starting with a letter or _. Runtime control names are reserved.",
      };
    }
    if (names.has(entry.name))
      return { values: {}, error: "Each variable name must appear only once." };
    names.add(entry.name);
  }
  const parsed = shellEnvironmentSetSchema.safeParse(
    Object.fromEntries(entries.map(({ name, value }) => [name, value])),
  );
  return parsed.success
    ? { values: parsed.data }
    : { values: {}, error: parsed.error.issues[0]?.message ?? "The variable map is invalid." };
}

export const shellEnvironmentPatternSchema = z
  .string()
  .trim()
  .refine((value) => ENV_PATTERN.test(value), {
    message: "must be a variable name with optional * and ? (letters, digits and _ only)",
  });

const patternListSchema = z.array(shellEnvironmentPatternSchema).max(MAX_PATTERNS);

export const shellEnvironmentInheritSchema = z.enum(["all", "core", "none"]);
export type ShellEnvironmentInherit = z.infer<typeof shellEnvironmentInheritSchema>;

export const shellEnvironmentPolicySchema = z
  .object({
    inherit: shellEnvironmentInheritSchema.default("all"),
    /** Also inherited, in addition to `inherit`. */
    include: patternListSchema.optional(),
    /** Never inherited; wins over everything else. */
    exclude: patternListSchema.optional(),
    /** Secret-looking variables that are passed (and inherited) anyway. */
    secretAllowlist: patternListSchema.optional(),
    /** Explicit literal values; inherited-value filters do not apply to these authored values. */
    set: shellEnvironmentSetSchema.optional(),
  })
  .strict();
export type ShellEnvironmentPolicy = z.infer<typeof shellEnvironmentPolicySchema>;

/** Applies validated literals; returns false for an absent/empty map to preserve legacy defaults. */
export function applyShellEnvironmentSet(
  env: Record<string, string>,
  policy: ShellEnvironmentPolicy | undefined,
): boolean {
  if (!policy?.set || Object.keys(policy.set).length === 0) return false;
  Object.assign(env, shellEnvironmentSetSchema.parse(policy.set));
  return true;
}

/** No policy configured: inherit everything except secret-looking variables. */
export const DEFAULT_SHELL_ENVIRONMENT_POLICY: ShellEnvironmentPolicy = Object.freeze({
  inherit: "all",
}) as ShellEnvironmentPolicy;

function patternToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("")
    .map((char) =>
      char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/gu, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`, "iu");
}

/** True when `name` matches one of the patterns (`*`, `?`, compared without case). */
export function matchesEnvironmentPattern(
  name: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some(
    (pattern) => ENV_PATTERN.test(pattern) && patternToRegExp(pattern).test(name),
  );
}

/**
 * Names that hold a secret although no generic suffix says so: database connection strings, the
 * 1Password and Bitwarden CLI session keys, MySQL's password variable (`PWD` and `OLDPWD`, the
 * working directories, do not match) and error-reporting DSNs, which carry a client key.
 *
 * `SSH_AUTH_SOCK` is deliberately absent: it is the path of the SSH agent's socket, not a key, and
 * `git` over SSH and `ssh` itself need it to authenticate without reading private keys.
 */
const SECRET_ENV_NAME_PATTERNS: readonly RegExp[] = [
  /^DATABASE_URL$/iu,
  /^OP_SESSION_/iu,
  /^BW_SESSION$/iu,
  /_PWD$/iu,
  /^(?:.+_)?DSN$/iu,
];

/**
 * A name that says its value is a secret: the privacy filter's secret names (tokens, secrets,
 * passwords, API and access keys, credentials), any `*_KEY` name, every `AWS_*` name and the
 * connection-string, session and DSN names above.
 */
export function isSecretLookingEnvName(name: string): boolean {
  if (/^AWS_/iu.test(name)) return true;
  if (/_KEY$/iu.test(name)) return true;
  if (SECRET_ENV_NAME_PATTERNS.some((pattern) => pattern.test(name))) return true;
  return isSecretName(name);
}

/** `scheme://user:password@` anywhere in the value (a list of URLs is covered too). */
const URL_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:[^\s/?#@]+@/iu;
/** A query parameter whose name says it is a secret, such as `?password=` or `&token=`. */
const URL_SECRET_PARAMETER =
  /[?&;](?:password|passwd|pwd|pass|token|access_token|auth_token|api_key|apikey|secret|client_secret|sig|signature)=[^&;#\s]+/iu;

/**
 * A URL variable (`*_URL`, `*_URI`, `*_URLS`, `*_URIS`, or `URL`/`URI` alone) whose value carries
 * credentials: a password in its user information or a secret query parameter.
 */
export function isCredentialUrlVariable(name: string, value: string): boolean {
  if (!/(?:^|_)UR[LI]S?$/iu.test(name)) return false;
  return URL_WITH_PASSWORD.test(value) || URL_SECRET_PARAMETER.test(value);
}

/** A variable that looks secret by its name, or a URL variable whose value carries credentials. */
export function isSecretLookingEnvVariable(name: string, value: string): boolean {
  return isSecretLookingEnvName(name) || isCredentialUrlVariable(name, value);
}

/**
 * Internal bridge, state-file and host-socket variables whose target carries a per-process bearer
 * token, decryption passphrase or control socket. Kept by `sanitizeOrvletRuntimeEnv` for Orvlet's
 * own Local Host and agent runtime bootstrap (so Apple Foundation Models discovery/inference keep
 * working), and stripped unconditionally from untrusted child processes here.
 */
const ORVLET_INTERNAL_BRIDGE_ENV_NAMES = new Set([
  FOUNDATION_MODELS_STATE_FILE_ENV,
  FOUNDATION_MODELS_BASE_URL_ENV,
  "ORVLET_CREDENTIAL_PASSPHRASE_FILE",
  "ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET",
  "ORVLET_TERMINAL_HOST_DIR",
]);

/**
 * Orvlet's own provider keys, internal bridge pointers and agent keys (row 1809): `ORVLET_*` names
 * that say they are secrets, internal bridge/state pointers above, and any value shaped like an
 * Orvlet agent key. Removed from every untrusted child process whatever the policy says; not even
 * `secretAllowlist` or `include` brings them back.
 */
export function isOrvletOwnedSecretVariable(name: string, value: string): boolean {
  if (ORVLET_INTERNAL_BRIDGE_ENV_NAMES.has(name.toUpperCase())) return true;
  if (/^ORVLET_/iu.test(name) && isSecretLookingEnvName(name)) return true;
  return value.startsWith("orvlet-agent-");
}

export interface FilteredEnvironment {
  env: Record<string, string>;
  /** Names removed because they look secret (never their values). */
  removedSecretNames: string[];
}

/**
 * Applies the policy to an inherited environment: start from `inherit`, add `include` and
 * `secretAllowlist` matches, remove `exclude` matches, then remove secret-looking names that the
 * allowlist does not name.
 */
export function filterInheritedEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  policy: ShellEnvironmentPolicy | undefined,
): FilteredEnvironment {
  const effective = policy ?? DEFAULT_SHELL_ENVIRONMENT_POLICY;
  const env: Record<string, string> = {};
  const removedSecretNames: string[] = [];
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    // Brokered secrets stay in the agent whatever the policy says (specs/credential-broker.md).
    if (name.startsWith(CREDENTIAL_BROKER_SECRET_ENV_PREFIX)) {
      removedSecretNames.push(name);
      continue;
    }
    if (isOrvletOwnedSecretVariable(name, value)) {
      removedSecretNames.push(name);
      continue;
    }
    const allowlisted = matchesEnvironmentPattern(name, effective.secretAllowlist);
    const inherited =
      effective.inherit === "all" ||
      (effective.inherit === "core" &&
        matchesEnvironmentPattern(name, CORE_ENVIRONMENT_VARIABLE_PATTERNS)) ||
      matchesEnvironmentPattern(name, effective.include) ||
      allowlisted;
    if (!inherited) continue;
    if (matchesEnvironmentPattern(name, effective.exclude)) continue;
    if (!allowlisted && isSecretLookingEnvVariable(name, value)) {
      removedSecretNames.push(name);
      continue;
    }
    env[name] = value;
  }
  return { env, removedSecretNames };
}

/**
 * Whether a variable that Orvlet restores from its own records (proxy and CA pass-through) may be
 * set: never an excluded name, and a secret-looking name (or, with its value, a URL carrying
 * credentials) only when the allowlist names it.
 */
export function isRestoredEnvironmentVariableAllowed(
  name: string,
  policy: ShellEnvironmentPolicy | undefined,
  value?: string,
): boolean {
  if (isOrvletOwnedSecretVariable(name, value ?? "")) return false;
  const effective = policy ?? DEFAULT_SHELL_ENVIRONMENT_POLICY;
  if (matchesEnvironmentPattern(name, effective.exclude)) return false;
  const secret =
    value === undefined ? isSecretLookingEnvName(name) : isSecretLookingEnvVariable(name, value);
  return !secret || matchesEnvironmentPattern(name, effective.secretAllowlist);
}

/** Splits a comma- or line-separated field into patterns (empty entries dropped). */
export function parseEnvironmentPatternList(text: string): {
  patterns: string[];
  invalid: string[];
} {
  const patterns: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\n,]/u)) {
    const entry = raw.trim();
    if (!entry) continue;
    if (ENV_PATTERN.test(entry)) {
      if (!patterns.includes(entry)) patterns.push(entry);
    } else {
      invalid.push(entry);
    }
  }
  return { patterns, invalid };
}
