// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Credential redaction for log text (shared by log export and the Main log writer). Moved out of
// exportLogs.ts so the logger can redact each line as it is written without importing the exporter.

export const REDACTED_PLACEHOLDER = "***REDACTED***";
// Sensitive key name substrings: keys containing these fragments are treated as sensitive.
// This includes a custom name (such as db_password, my_secret, x-conn-string Not to be listed in a precise manner.
// Attention to:`token` / `auth` The following is a light-sleeping string, accompanied by the white list below to eliminate the error (such as input_tokens, author).
const SENSITIVE_KEY_SUBSTRING_PATTERN = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "credential",
  "api(?:_|-)?key",
  "access(?:_|-)?key",
  "private(?:_|-)?key",
  "auth",
  "cookie",
  "dsn",
  "conn(?:ection)?(?:_|-)?str(?:ing)?",
  "database(?:_|-)?url",
  "db(?:_|-)?url",
].join("|");
const SENSITIVE_KEY_NAME_REGEX = new RegExp(`(?:${SENSITIVE_KEY_SUBSTRING_PATTERN})`, "i");
// White lists: the fate sensitive subline but actually is not the key’s common key name, avoiding removing the barrier requires the above.
// cannot be arbitrary "*_tokens" All are listed, otherwise access_tokens/session_tokens will be exported;
// max_tokens/budget_tokens It is a model output and thought budget, not evidence, must be retained for judgment provider Application to the limit;
// Therefore, it is only clear LLM token The number/budgetfield, and author/authority This type contains "auth" The ordinary word.
const NON_SENSITIVE_KEY_NAME_ALLOWLIST_REGEX =
  /^(?:public(?:_|-)?key|keywords?|tokenizer|token(?:_|-)?count|(?:prompt|completion|total|input|output|cached|reasoning|max|budget|accepted(?:_|-)?prediction|rejected(?:_|-)?prediction|tool(?:_|-)?use(?:_|-)?prompt)(?:_|-)?tokens|author(?:s|ity|ed)?)$/i;

function isSensitiveKeyName(keyName: string): boolean {
  if (NON_SENSITIVE_KEY_NAME_ALLOWLIST_REGEX.test(keyName)) {
    return false;
  }
  return SENSITIVE_KEY_NAME_REGEX.test(keyName);
}

// The following rules match key-value pairs and use isSensitiveKeyName to decide whether to sanitize.
// The key name deny-list combines sensitive stems, prefixes, suffixes, and allowlisted exceptions.
// Keys may be escaped (`\"apiKey\"` inside a logged JSON string). An unquoted value never starts
// with `{` or `[`, so a nested object is not swallowed as the value of its parent key and its own
// keys (`{"headers":{"Authorization":"…"}}`) are still examined.
const JSON_STYLE_SENSITIVE_VALUE_REGEX =
  /(\\?["'])([A-Za-z0-9_.-]+)\1(\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,\r\n}\]{[\s][^,\r\n}\]]*)/g;
const ASSIGNMENT_STYLE_SENSITIVE_VALUE_REGEX =
  /((?:^|\n)[ \t]*)([A-Za-z0-9_.-]+)([ \t]*=[ \t]*)([^\r\n#]+)/g;
const HEADER_STYLE_SENSITIVE_VALUE_REGEX =
  /((?:^|\n)[ \t]*)([A-Za-z0-9-]+)([ \t]*:[ \t]*)([^\r\n]+)/g;
// The same two shapes after a log line prefix (`[time] [level] [pid] [source] OPENAI_API_KEY=…`,
// `… x-api-key: …`): an assignment value ends at whitespace, a header value at the end of the line.
const INLINE_ASSIGNMENT_SENSITIVE_VALUE_REGEX =
  /([\s\][(,;])([A-Za-z_][A-Za-z0-9_.-]*)(=)([^\s,;&#)\]}]+)/g;
const INLINE_HEADER_SENSITIVE_VALUE_REGEX =
  /([\s\]])([A-Za-z][A-Za-z0-9-]*)(:[ \t]+)([^\r\n]+)/g;
const BEARER_TOKEN_REGEX = /(Bearer\s+)([^\s"']+)/g;
// Well-known key and token shapes, redacted wherever they appear (an error message can quote one).
const KNOWN_SECRET_VALUE_REGEX =
  /\b(?:sk-(?:proj-|live-|ant-|or-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const QUERY_TOKEN_REGEX =
  /([?&](?:key|api(?:_|-)?key|access(?:_|-)?token|refresh(?:_|-)?token|token|password|passwd|pwd|secret|client(?:_|-)?secret|auth(?:_|-)?token|session(?:_|-)?token)=)([^&#\s]+)/gi;
// Sanitize credentials by value pattern: match scheme://user:pass@host URLs directly
// even without a recognized key name, covering postgres/mysql/mongodb/redis/amqp connection strings.
// Preserves the scheme and host for troubleshooting.
// The username part is optional to cover redis://:password@host.
// Passwords with embedded '@' characters (such as P@ssw0rd) are matched up to the host delimiter to avoid leaving fragments.
const CONNECTION_STRING_CREDENTIALS_REGEX =
  /\b([a-z][a-z0-9+.-]*:\/\/)([^:/\s]*):([^/\s]+)@(?=[^@/\s])/gi;

function redactValue(rawValue: string): string {
  const leadingSpaces = rawValue.match(/^\s*/)?.[0] ?? "";
  const trailingSpaces = rawValue.match(/\s*$/)?.[0] ?? "";
  const core = rawValue.trim();
  const quote =
    core.startsWith('"') && core.endsWith('"')
      ? '"'
      : core.startsWith("'") && core.endsWith("'")
        ? "'"
        : "";
  const redacted = quote ? `${quote}${REDACTED_PLACEHOLDER}${quote}` : REDACTED_PLACEHOLDER;
  return `${leadingSpaces}${redacted}${trailingSpaces}`;
}

function redactHeaderValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+.+$/i, `Bearer ${REDACTED_PLACEHOLDER}`);
  }
  return REDACTED_PLACEHOLDER;
}

function redactConnectionStringCredentials(rawContent: string): string {
  // postgres://admin:secret@host → postgres://***REDACTED***:***REDACTED***@host
  return rawContent.replace(
    CONNECTION_STRING_CREDENTIALS_REGEX,
    (_match, scheme: string) => `${scheme}${REDACTED_PLACEHOLDER}:${REDACTED_PLACEHOLDER}@`,
  );
}

export function sanitizeSensitiveLogContent(rawContent: string): string {
  // Export logs cannot be copied as the original file: it will put the user configuration and protocol logs in the file token/apiKey Together to bring out.
  // Sanitization preserves file structure and context while redacting secret values.
  // Here, in the export phase, the unification of common sensitive values is de-allerged, the fields and log lines are still fully preserved, supporting the continued positioning problem.
  // The key name is no longer a hard-coded blacklist, but a sensitive key name + The Child Combined + Exceptions from the White List ( isSensitiveKeyName),
  // And overlap the value-shaped connector sensitive to cover customized named sensitive information, such as the database connector.
  return redactConnectionStringCredentials(rawContent)
    .replace(
      JSON_STYLE_SENSITIVE_VALUE_REGEX,
      (match, quote: string, keyName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(keyName)
          ? `${quote}${keyName}${quote}${separator}${redactValue(rawValue)}`
          : match,
    )
    .replace(
      ASSIGNMENT_STYLE_SENSITIVE_VALUE_REGEX,
      (match, prefix: string, keyName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(keyName)
          ? `${prefix}${keyName}${separator}${redactValue(rawValue)}`
          : match,
    )
    .replace(
      HEADER_STYLE_SENSITIVE_VALUE_REGEX,
      (match, prefix: string, headerName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(headerName)
          ? `${prefix}${headerName}${separator}${redactHeaderValue(rawValue)}`
          : match,
    )
    .replace(
      INLINE_ASSIGNMENT_SENSITIVE_VALUE_REGEX,
      (match, prefix: string, keyName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(keyName) && !rawValue.startsWith(REDACTED_PLACEHOLDER)
          ? `${prefix}${keyName}${separator}${REDACTED_PLACEHOLDER}`
          : match,
    )
    .replace(
      INLINE_HEADER_SENSITIVE_VALUE_REGEX,
      (match, prefix: string, headerName: string, separator: string, rawValue: string) =>
        isSensitiveKeyName(headerName) && !rawValue.includes(REDACTED_PLACEHOLDER)
          ? `${prefix}${headerName}${separator}${redactHeaderValue(rawValue)}`
          : match,
    )
    .replace(BEARER_TOKEN_REGEX, `$1${REDACTED_PLACEHOLDER}`)
    .replace(QUERY_TOKEN_REGEX, `$1${REDACTED_PLACEHOLDER}`)
    .replace(KNOWN_SECRET_VALUE_REGEX, REDACTED_PLACEHOLDER);
}
