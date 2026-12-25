// MCP server commands from untrusted sources (orvlet:// links, recipe files): which environment
// variables they may set, and how their commands are shown so nothing is hidden (specs/orvlet-links.md,
// specs/recipes.md). Pure.

/**
 * Environment variables a shared server may not set: they change how a program or its runtime
 * loads code or finds executables, so a value typed for them could turn a harmless-looking command
 * into another.
 */
export const FORBIDDEN_SERVER_ENV_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "ELECTRON_RUN_AS_NODE",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_EXTERNAL_DIFF",
  "GIT_EXEC_PATH",
  "GIT_PAGER",
  "GIT_EDITOR",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "PIP_INDEX_URL",
  "PIP_EXTRA_INDEX_URL",
  "UV_INDEX_URL",
  "UV_EXTRA_INDEX_URL",
  "UV_DEFAULT_INDEX",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);
// GIT_CONFIG_ covers GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY_n/VALUE_n and GIT_CONFIG_GLOBAL/SYSTEM.
export const FORBIDDEN_SERVER_ENV_PREFIXES: readonly string[] = ["DYLD_", "LD_", "NPM_CONFIG_", "ORVLET_", "GIT_CONFIG_"];
// Names that end in these run a program when a tool asks for a password (git, ssh, sudo).
const FORBIDDEN_SERVER_ENV_SUFFIXES: readonly string[] = ["_ASKPASS"];

export function isForbiddenServerEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    FORBIDDEN_SERVER_ENV_NAMES.has(upper) ||
    FORBIDDEN_SERVER_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    FORBIDDEN_SERVER_ENV_SUFFIXES.some((suffix) => upper.endsWith(suffix))
  );
}

// C0/C1 controls and DEL, plus the Unicode bidirectional and invisible formatting characters that
// can make displayed text read differently from what runs.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/gu;

export function hasUnsafeDisplayCharacters(text: string): boolean {
  UNSAFE_TEXT.lastIndex = 0;
  return UNSAFE_TEXT.test(text);
}

/** The text with every control, bidi or invisible formatting character shown as `\u{XXXX}`. */
export function escapeUnsafeDisplayText(text: string): string {
  return text.replace(UNSAFE_TEXT, (char) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`);
}

const SECRET_NAME = /pass(word)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth/i;

/** Whether a name looks like it holds a secret (password, token, API key…). */
export function looksLikeSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** An environment value as shown: masked when its name looks secret, escaped otherwise. */
export function displayServerEnvValue(name: string, value: string): string {
  if (looksLikeSecretName(name)) return `•••• (${value.length} characters, hidden because the name looks like a secret)`;
  return escapeUnsafeDisplayText(value);
}

/** A command and its arguments as a quoted list, e.g. `npx ["-y", "pkg"]`, with unsafe characters escaped. */
export function displayServerCommand(command: string, args: readonly string[]): string {
  const quoted = args.map((arg) => JSON.stringify(escapeUnsafeDisplayText(arg)).replace(/\\\\u\{/gu, "\\u{"));
  return `${escapeUnsafeDisplayText(command)} [${quoted.join(", ")}]`;
}
