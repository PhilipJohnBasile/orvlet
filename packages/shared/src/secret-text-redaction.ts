// Secret redaction for text that leaves Orvlet at the user's request (copy, export, share a task):
// the shared feedback redaction (authorization headers, bearer tokens, `key=value` secrets, private
// keys, credentials in URLs, home-folder paths) plus well-known token shapes that carry no key the
// shared helper could key on (specs/conversation-export.md). Pure.
import { redactFeedbackText } from "./feedbackPrivacy.js";

export { USER_HOME_PATH_PATTERN, isDiagnosticBodyFieldName, isSecretField } from "./feedbackPrivacy.js";

export const SECRET_REDACTION_MARKER = "[REDACTED]";

/**
 * ReDoS-safe bounded-quantifier credential shapes (OpenAI `sk-`/`T3BlbkFJ`, Anthropic, GitHub,
 * GitLab, Hugging Face, Slack, AWS, Alibaba Cloud, Google, Stripe, JWT, and PEM private keys).
 * Every quantifier carries an explicit upper bound so scanning stays linear on untrusted text.
 */
export interface BoundedSecretPattern {
  readonly kind: string;
  readonly pattern: RegExp;
}

export const BOUNDED_SECRET_PATTERNS: readonly BoundedSecretPattern[] = [
  { kind: "openai_legacy_key", pattern: /\bsk-[A-Za-z0-9]{10,128}T3BlbkFJ[A-Za-z0-9]{20,512}\b/g },
  { kind: "api_key_sk", pattern: /\bsk-(?:ant-|proj-|live-|or-)?[A-Za-z0-9_-]{16,256}\b/g },
  { kind: "stripe_restricted_key", pattern: /\brk_(?:live|test)_[A-Za-z0-9]{16,128}\b/g },
  { kind: "github_token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,128}\b/g },
  { kind: "github_pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,160}\b/g },
  { kind: "gitlab_pat", pattern: /\b(?:glpat|glptt|gldt)-[A-Za-z0-9_-]{12,128}\b/g },
  { kind: "huggingface_token", pattern: /\bhf_[A-Za-z0-9]{20,128}\b/g },
  { kind: "slack_token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,128}\b/g },
  { kind: "aws_access_key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "alibaba_access_key", pattern: /\bLTAI[A-Za-z0-9]{12,32}\b/g },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{30,64}\b/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,256}\.[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10,512}\b/g },
  {
    kind: "pem_private_key",
    pattern: /-----BEGIN (?:[A-Z0-9 ]{0,32})PRIVATE KEY-----[\s\S]{0,8192}?-----END (?:[A-Z0-9 ]{0,32})PRIVATE KEY-----/g,
  },
];

/** Well-known credential shapes (OpenAI/Anthropic/Alibaba/HF/Stripe/GitHub/GitLab/Slack/AWS/Google/JWT/PEM). */
export const SECRET_TOKEN_SHAPES: readonly RegExp[] = BOUNDED_SECRET_PATTERNS.map((entry) => entry.pattern);

export interface SecretScanFinding {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Scans text for credential shapes using bounded-quantifier patterns without returning raw secret
 * values. Safe for auto-memory guards, team-memory writes, and distillation trace harvesting.
 */
export function scanTextForSecrets(text: string): SecretScanFinding[] {
  if (!text) return [];
  const findings: SecretScanFinding[] = [];
  for (const { kind, pattern } of BOUNDED_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      findings.push({ kind, start: match.index, end: match.index + match[0].length });
      if (match[0].length === 0) break;
    }
    pattern.lastIndex = 0;
  }
  findings.sort((left, right) => left.start - right.start || left.end - right.end);
  return findings;
}

/** Home folder paths are replaced by this marker (they name the user); it is counted like a secret. */
export const USER_PATH_REDACTION_MARKER = "[USER_PATH]";
export const EMAIL_REDACTION_MARKER = "[EMAIL]";
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function countOccurrences(text: string, marker: string): number {
  let count = 0;
  let index = text.indexOf(marker);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(marker, index + marker.length);
  }
  return count;
}

function countMarkers(text: string): number {
  return (
    countOccurrences(text, SECRET_REDACTION_MARKER) +
    countOccurrences(text, USER_PATH_REDACTION_MARKER) +
    countOccurrences(text, EMAIL_REDACTION_MARKER)
  );
}

/**
 * Redacted text and the number of values replaced, home folder paths included (markers already in
 * the input are not counted). `emails` also replaces e-mail addresses.
 */
export function redactSecretTextWithCount(
  text: string,
  options: { emails?: boolean } = {},
): { text: string; redactions: number } {
  const before = countMarkers(text);
  let result = redactFeedbackText(text);
  for (const shape of SECRET_TOKEN_SHAPES) result = result.replace(shape, SECRET_REDACTION_MARKER);
  if (options.emails) result = result.replace(EMAIL_PATTERN, EMAIL_REDACTION_MARKER);
  return { text: result, redactions: Math.max(0, countMarkers(result) - before) };
}

export function redactSecretText(text: string): string {
  return redactSecretTextWithCount(text).text;
}
