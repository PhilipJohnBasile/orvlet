// Redacts secrets from a tool input before it is shown to the approval reviewer's model
// (specs/approval-reviewer.md). The reviewer only needs the shape of the call, never a credential.

import { SECRET_ASSIGNMENT_PATTERN, SECRET_VALUE_PATTERNS, URL_CREDENTIAL_PATTERN } from "@orvlet/shared";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";

const REDACTED = "[redacted]";
const MAX_STRING_LENGTH = 4_000;
const MAX_DEPTH = 6;
const MAX_ENTRIES = 64;

const SECRET_KEY_PATTERN =
  /(pass(word|wd|phrase)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|auth(orization)?|credential|cookie|session[-_]?id|bearer|signature)/i;

// Token, assignment and URL-credential patterns are shared with security_scan (specs/security-scan.md).
const SECRET_PATTERNS: readonly RegExp[] = SECRET_VALUE_PATTERNS.map((entry) => entry.pattern);

// Long strings that look random (mixed letters and digits, no spaces).
const HIGH_ENTROPY_PATTERN = /\b[A-Za-z0-9+/_=-]{40,}\b/g;

/**
 * Every text sent to a reviewer or advisor model (specs/approval-reviewer.md,
 * specs/advisor-model.md, specs/model-routing-and-review-loops.md): the reviewer's own patterns and
 * then the shared secret detector (`key: value`, `key=value` and `"key": "value"` secrets in YAML,
 * .env and JSON, token shapes, credentials in URLs, home-folder paths). Not shortened; callers clip.
 */
export function redactReviewerText(value: string): string {
  return redactSecretText(redactReviewerPatterns(value));
}

export function redactReviewerString(value: string): string {
  let result = redactReviewerText(value);
  if (result.length > MAX_STRING_LENGTH) {
    result = `${result.slice(0, MAX_STRING_LENGTH)}… [${result.length - MAX_STRING_LENGTH} more characters]`;
  }
  return result;
}

function redactReviewerPatterns(value: string): string {
  let result = value;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  result = result.replace(
    SECRET_ASSIGNMENT_PATTERN,
    (_match, name: string) => `${name}=${REDACTED}`,
  );
  result = result.replace(
    URL_CREDENTIAL_PATTERN,
    (_match, scheme: string) => `${scheme}${REDACTED}@`,
  );
  result = result.replace(HIGH_ENTROPY_PATTERN, (match) =>
    /[0-9]/.test(match) && /[A-Za-z]/.test(match) && !/^[a-z0-9_/-]+$/.test(match)
      ? REDACTED
      : match,
  );
  return result;
}

/**
 * Whether `redactReviewerInput` keeps all of this value: no string is shortened, no item or key is
 * left out and nothing is nested too deeply. Values under secret-looking keys are redacted on
 * purpose and count as complete.
 */
export function isReviewerInputComplete(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof value === "string") return redactReviewerText(value).length <= MAX_STRING_LENGTH;
  if (Array.isArray(value)) {
    return value.length <= MAX_ENTRIES && value.every((item) => isReviewerInputComplete(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > MAX_ENTRIES) return false;
    return entries.every(
      ([key, item]) =>
        (SECRET_KEY_PATTERN.test(key) && (typeof item === "string" || typeof item === "object") && item !== null) ||
        isReviewerInputComplete(item, depth + 1),
    );
  }
  return true;
}

/** A JSON-safe copy of a tool input with secrets replaced by "[redacted]". */
export function redactReviewerInput(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[nested value omitted]";
  if (typeof value === "string") return redactReviewerString(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ENTRIES).map((item) => redactReviewerInput(item, depth + 1));
    if (value.length > MAX_ENTRIES) items.push(`[${value.length - MAX_ENTRIES} more items]`);
    return items;
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_ENTRIES);
    for (const [key, item] of entries) {
      result[key] =
        SECRET_KEY_PATTERN.test(key) &&
        (typeof item === "string" || typeof item === "object") &&
        item !== null
          ? REDACTED
          : redactReviewerInput(item, depth + 1);
    }
    return result;
  }
  return String(value);
}
