export const REDACTION_PLACEHOLDER = "[redacted]";

const SENSITIVE_HEADERS = new Set([
  "authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "api-key",
  "openai-api-key", "anthropic-api-key", "x-auth-token", "x-access-token", "x-secret-key",
  "x-session-token", "x-csrf-token", "x-xsrf-token",
]);
const SENSITIVE_HEADER_RE = /(?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret|password|passwd|credential|authorization|cookie)/i;
const SENSITIVE_JSON_KEY_RE = /(?:api[-_]?key|authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|secret|password|passwd|private[-_]?key|pkcs8|cookie|bearer|credential)/i;
const SECRET_TEXT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1${REDACTION_PLACEHOLDER}`],
  [/\b(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, `$1${REDACTION_PLACEHOLDER}`],
  [/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9._-]{8,}\b/g, REDACTION_PLACEHOLDER],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, REDACTION_PLACEHOLDER],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, REDACTION_PLACEHOLDER],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTION_PLACEHOLDER],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTION_PLACEHOLDER],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTION_PLACEHOLDER],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTION_PLACEHOLDER],
  [/("(?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|password|private[-_]?key)"\s*:\s*")([^"]+)(")/gi, `$1${REDACTION_PLACEHOLDER}$3`],
];

export interface SseChunkTimelineEntry { delayMs: number; offsetMs: number; byteLength: number; chunk: string }

export function redactTextSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Apply the same patterns as the preview without relying on TCP reads lining up with secrets. */
export function redactSseTimeline(timeline: SseChunkTimelineEntry[]): SseChunkTimelineEntry[] {
  const parts = timeline.map((entry) => entry.chunk);
  let text = parts.join("");
  for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) {
    const matches = Array.from(text.matchAll(pattern));
    if (!matches.length) continue;
    let position = 0;
    const starts = parts.map((part) => {
      const start = position;
      position += part.length;
      return start;
    });
    // Edit from the end so earlier offsets remain valid. Defer a split replacement until
    // the last contributing read, retaining empty checkpoints and the original byte counts.
    let index = parts.length - 1;
    for (const match of matches.reverse()) {
      const end = match.index + match[0].length;
      while (index > 0 && starts[index]! >= end) index--;
      const last = index;
      const suffix = parts[last]!.slice(end - starts[last]!);
      while (index > 0 && starts[index]! > match.index) parts[index--] = "";
      parts[index] = parts[index]!.slice(0, match.index - starts[index]!);
      parts[last] = parts[last]! + match[0].replace(pattern, replacement) + suffix;
    }
    text = parts.join("");
  }
  return timeline.map((entry, i) => ({ ...entry, chunk: parts[i]! }));
}

export function redactHeaders(headers: Readonly<Record<string, string | string[] | number | undefined>>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (SENSITIVE_HEADERS.has(name) || SENSITIVE_HEADER_RE.test(name)) { sanitized[name] = REDACTION_PLACEHOLDER; continue; }
    const joined = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue === undefined ? "" : String(rawValue);
    sanitized[name] = redactTextSecrets(joined);
  }
  return sanitized;
}

function shouldRedactJsonKey(key: string): boolean {
  const norm = key.replaceAll(/[-_]/g, "").toLowerCase();
  return SENSITIVE_JSON_KEY_RE.test(key) || norm === "sig" || norm === "signature" || norm.endsWith("cipher");
}

export function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") return redactTextSecrets(value);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = shouldRedactJsonKey(k) ? REDACTION_PLACEHOLDER : redactJsonValue(v);
  return out;
}
