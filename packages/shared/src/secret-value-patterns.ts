// Secret values that look like credentials (specs/security-scan.md). One list shared by the approval
// reviewer's redaction (specs/approval-reviewer.md) and the security_scan tool, so both recognize the
// same tokens. Patterns are global regular expressions; clone them (`new RegExp(p.source, p.flags)`)
// or reset `lastIndex` before reusing one with `exec`.

import { SECRET_TOKEN_PATTERNS } from "./privacy-filter/secret-patterns.js";

export interface SecretValuePattern {
  /** Stable rule id reported by security_scan. */
  readonly id: string;
  readonly name: string;
  readonly severity: "high" | "medium";
  readonly pattern: RegExp;
}

// The token shapes come from the privacy filter's `SECRET_TOKEN_PATTERNS` (specs/privacy-filter.md),
// so the privacy filter, the request inspector, the approval reviewer and security_scan recognize
// exactly the same tokens. This list only adds rule ids, names and severity, in the same order.
const SECRET_VALUE_RULES: readonly Omit<SecretValuePattern, "pattern">[] = [
  { id: "secret.private-key", name: "Private key", severity: "high" },
  { id: "secret.authorization-header", name: "Authorization credential", severity: "high" },
  { id: "secret.api-key", name: "API key", severity: "high" },
  { id: "secret.github-token", name: "GitHub token", severity: "high" },
  { id: "secret.slack-token", name: "Slack token", severity: "high" },
  { id: "secret.aws-access-key", name: "AWS access key id", severity: "high" },
  { id: "secret.google-api-key", name: "Google API key", severity: "high" },
  { id: "secret.jwt", name: "JSON Web Token", severity: "medium" },
  { id: "secret.service-token", name: "Service token", severity: "high" },
];

if (SECRET_VALUE_RULES.length !== SECRET_TOKEN_PATTERNS.length) {
  throw new Error("SECRET_VALUE_RULES must describe every SECRET_TOKEN_PATTERNS entry, in order.");
}

export const SECRET_VALUE_PATTERNS: readonly SecretValuePattern[] = SECRET_VALUE_RULES.map(
  (rule, index) => ({ ...rule, pattern: SECRET_TOKEN_PATTERNS[index]! }),
);

/** NAME=value assignments whose name looks like a secret (shell commands, env files). */
export const SECRET_ASSIGNMENT_PATTERN =
  /\b([A-Za-z_][A-Za-z0-9_]*(PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi;

/**
 * scheme://user:password@host, redaction shape: group 1 is the scheme, and user and password are both
 * replaced. (The privacy filter's pattern of the same name in `@orvlet/shared/privacy-filter`
 * captures the password alone.)
 */
export const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
