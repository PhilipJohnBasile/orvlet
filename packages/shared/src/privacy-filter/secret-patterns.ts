// Credential token shapes shared by the privacy filter, the approval reviewer's redaction and the
// request inspector (specs/privacy-filter.md, specs/approval-reviewer.md, specs/request-inspector.md).
// Each pattern is global; callers that use `exec` loops must reset `lastIndex` (or use matchAll).

export const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:glpat|hf|npm|pypi|dop_v1|shpat|sq0csp)[-_][A-Za-z0-9_-]{16,}/g,
];

/** `scheme://user:password@` — the password is group 2. */
export const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)([^\s/@]+)@/gi;

/**
 * The same URL credential for detection, started only at the beginning of a run of scheme
 * characters (leading digits, `+`, `.` or `-` skipped as group 1), so a long dotted or dashed run is
 * not rescanned from every position. The password is group 3.
 */
const URL_CREDENTIAL_DETECTION = /(?<![a-z0-9+.-])([0-9+.-]*)([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)([^\s/@]+)@/gi;

/** A span of text that holds a secret; `start`/`end` cover only the secret value. */
export interface SecretSpan {
  start: number;
  end: number;
}

// Detection-grade shapes: the reviewer's families with a validator each, tuned so kebab-case
// identifiers (`pk-release-candidate-build`) and prose ("Token authentication") do not match.
interface TokenRule {
  pattern: RegExp;
  /** Index of the capture group holding the value; 0 is the whole match. */
  group?: number;
  valid?: (value: string) => boolean;
}

const hasDigit = (value: string) => /\d/.test(value);
const hasLetter = (value: string) => /[A-Za-z]/.test(value);

function looksLikeCredentialValue(value: string): boolean {
  if (value.length < 12) return false;
  if (/^[a-z]+$/.test(value)) return false;
  return hasDigit(value) || (/[A-Z]/.test(value) && /[a-z]/.test(value) && value.length >= 20);
}

const TOKEN_RULES: readonly TokenRule[] = [
  // A complete block, or an unterminated one up to the end of its base64 lines (never the rest of
  // the text).
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z ]*PRIVATE KEY-----/g },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]{0,16384}?-----END [A-Z ]*PRIVATE KEY-----)(?:[ \t]*\r?\n?[ \t]*[A-Za-z0-9+/=]{4,100})+/g },
  {
    pattern: /\b(?:Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{8,})/gi,
    group: 1,
    valid: looksLikeCredentialValue,
  },
  {
    pattern: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
    // A key has digits and letters in its random part; a hyphenated identifier does not.
    valid: (value) => {
      const body = value.slice(3);
      return hasDigit(body) && hasLetter(body) && !/^[a-z]+(?:-[a-z]+)*$/.test(body);
    },
  },
  { pattern: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { pattern: /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, valid: hasDigit },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, valid: hasDigit },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    pattern: /\b(?:glpat|hf|npm|pypi|dop_v1|shpat|sq0csp)[-_][A-Za-z0-9_-]{16,}/g,
    valid: (value) => hasDigit(value) && !/^[a-z_-]+$/.test(value),
  },
];

// A name that says its value is a secret, compared after removing separators and case.
const SECRET_NAME_SUFFIXES = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "secretkey",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "sessiontoken",
  "bearertoken",
  "apikey",
  "accesskey",
  "privatekey",
  "credential",
  "credentials",
  "webhooksecret",
  "signingkey",
  "encryptionkey",
];

export function isSecretName(name: string): boolean {
  const normalized = name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (!normalized) return false;
  return SECRET_NAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

// Values that are not secrets even under a secret name: placeholders, references and literals.
const NOT_A_SECRET_VALUE =
  /^(?:|x+|\*+|\.+|-+|changeme|change-me|password|passwd|secret|token|example|placeholder|redacted|\[redacted\]|todo|tbd|none|null|nil|undefined|true|false|string|number|boolean|any|unknown|required|optional|your[-_ ].*|<.*>|\{\{.*\}\}|\$\{.*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_]+%|process\.env\..*|os\.environ.*|env\(.*\)|\[[A-Z]{2,12}_\d{1,6}\])$/i;

function isSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (NOT_A_SECRET_VALUE.test(trimmed) || /redacted|example|placeholder|dummy/i.test(trimmed)) {
    return false;
  }
  return trimmed.length >= 6;
}

/**
 * A literal under a secret name is a secret only when it looks like one: no spaces, no code
 * (interpolation, calls), and random-looking (letters and digits, mixed case, or symbols). Labels
 * such as `credential: "credential"`, `TID_PASSWORD = "ssh-auth-password"` or
 * `credentials: "omit"` are not.
 */
export function looksLikeSecretLiteral(value: string): boolean {
  const trimmed = value.trim();
  if (!isSecretValue(trimmed) || trimmed.length < 8 || /\s/.test(trimmed)) return false;
  if (/[(){}$\\`<>]/.test(trimmed)) return false;
  const letters = /[A-Za-z]/.test(trimmed);
  if (letters && /\d/.test(trimmed)) return true;
  if (/[A-Z]/.test(trimmed) && /[a-z]/.test(trimmed) && trimmed.length >= 16) {
    return !/^(?:[A-Z][a-z]+)+$/.test(trimmed);
  }
  return /[^A-Za-z0-9_.-]/.test(trimmed) && trimmed.length >= 12;
}

// NAME=value in .env files and shell (uppercase names, optionally exported).
const ENV_ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*("[^"\n]*"|'[^'\n]*'|[^\s#'"]+)/gm;
// "name": "value" and name: "value" (JSON, YAML, object literals) — quoted string values only.
// A match starts only at the beginning of a run of name characters (letters, digits, `_`, `.`,
// `-`): without that, every position inside a long run retried the whole run, which took seconds
// on large tool output. Leading `-`/`.` of the run (`--password=`, `.secret =`) are skipped and the
// name may start with a digit (`1password=`), so each name the old pattern found inside a run is
// still found from the run's start.
const QUOTED_ASSIGNMENT = /(["']?)(?<![A-Za-z0-9_.-])[.-]*([A-Za-z0-9_][A-Za-z0-9_.-]*)\1[ \t]*[:=][ \t]*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/g;
// YAML `name: value` at the start of a line with a plain scalar that looks like a credential.
const YAML_ASSIGNMENT = /^[ \t]*([A-Za-z_][A-Za-z0-9_.-]*):[ \t]+([^\s#'"(){}[\];,]+)[ \t]*$/gm;

function pushUnquoted(spans: SecretSpan[], matchStart: number, full: string, value: string): void {
  const offset = full.lastIndexOf(value);
  if (offset < 0) return;
  let start = matchStart + offset;
  let end = start + value.length;
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    start += 1;
    end -= 1;
  }
  if (end > start) spans.push({ start, end });
}

function unquote(value: string): string {
  return (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    ? value.slice(1, -1)
    : value;
}

/** Finds secret values in text: token shapes, URL passwords and values of secret-named assignments. */
export function findSecretSpans(text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const rule of TOKEN_RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const group = rule.group ?? 0;
      const value = match[group];
      if (!value || (rule.valid && !rule.valid(value))) continue;
      const start = match.index! + (group === 0 ? 0 : match[0].indexOf(value));
      spans.push({ start, end: start + value.length });
    }
  }
  for (const match of text.matchAll(URL_CREDENTIAL_DETECTION)) {
    const password = match[3]!;
    if (!isSecretValue(password)) continue;
    const start = match.index! + match[1]!.length + match[2]!.length;
    spans.push({ start, end: start + password.length });
  }
  for (const match of text.matchAll(ENV_ASSIGNMENT)) {
    const [full, name, value] = match;
    if (!isSecretName(name!) || !looksLikeSecretLiteral(unquote(value!))) continue;
    pushUnquoted(spans, match.index!, full, value!);
  }
  for (const match of text.matchAll(QUOTED_ASSIGNMENT)) {
    const [full, , name, value] = match;
    if (!isSecretName(name!) || !looksLikeSecretLiteral(unquote(value!))) continue;
    pushUnquoted(spans, match.index!, full, value!);
  }
  for (const match of text.matchAll(YAML_ASSIGNMENT)) {
    const [full, name, value] = match;
    if (!isSecretName(name!) || !looksLikeSecretLiteral(value!) || value!.startsWith("this.")) continue;
    pushUnquoted(spans, match.index!, full, value!);
  }
  return spans;
}
