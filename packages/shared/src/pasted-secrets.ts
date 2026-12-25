// Pasted API keys never reach the model (specs/pasted-secret-vault.md, row 2619). The Host replaces a secret that
// looks like a credential in a user's message with `{{secret:<id>}}` before the message is recorded or sent, keeps
// the value in the credential store (`pasted:<id>`), and the agent fills the placeholder in only when a tool call
// the user approved needs it. Pure helpers; the credential store and the Host request live elsewhere.
import { createHash } from "node:crypto";
import { z } from "zod";
import { detectPrivacyFilterSpans } from "./privacy-filter/detectors.js";
import type { SecretRequestStoreParams, SecretRequestStoreResponse } from "./secret-request-schema.js";

export {
  SECRET_REQUEST_ANSWER_TIMEOUT_MS,
  SECRET_REQUEST_FIELD_NAME_MAX,
  SECRET_REQUEST_LABEL_MAX,
  SECRET_REQUEST_MAX_FIELDS,
  SECRET_REQUEST_PLACEHOLDER_MAX,
  SECRET_REQUEST_REASON_MAX,
  SECRET_REQUEST_URL_MAX,
  SECRET_REQUEST_VALUE_MAX,
  isValidSecretRequestFieldName,
  isValidSecretRequestUrl,
  parseSecretRequestUrl,
  secretRequestAnswerSchema,
  secretRequestConsumeParamsSchema,
  secretRequestFieldSchema,
  secretRequestFieldsSchema,
  secretRequestStoreParamsSchema,
  secretRequestStoreResponseSchema,
  secretRequestUrlSchema,
  validateSecretRequestOptions,
  type SecretRequestField,
  type SecretRequestStoreAnswer,
  type SecretRequestStoreParams,
  type SecretRequestStoreResponse,
} from "./secret-request-schema.js";

export const PASTED_SECRET_CREDENTIAL_PREFIX = "pasted:";
const PLACEHOLDER = /\{\{secret:([a-f0-9]{16})\}\}/gu;

export const pastedSecretRequestParamsSchema = z
  .object({
    requestId: z.string().min(1).max(200),
    id: z.string().regex(/^[a-f0-9]{16}$/u),
    /** `workspaceIdentity?.trim() || workspacePath` of the asking task; binds an agent-requested reference (row 3127). */
    projectKey: z.string().min(1).max(4096).optional(),
  })
  .strict();
export const pastedSecretResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), secret: z.string().min(1).max(16_384) }).strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);

// Agent-initiated secret requests (row 3127, Wave 1E; specs/agent-secret-requests.md): the agent process
// holds the user's answer only long enough to hand it to the owning Host, which stores it behind a
// reference or owner-only file(s). Schemas and bounds live in ./secret-request-schema.ts and are
// re-exported at the top of this module.

export interface SecretRequestStore {
  store(params: SecretRequestStoreParams): Promise<SecretRequestStoreResponse>;
  consumeFile(path: string): Promise<void>;
}
let secretRequestStore: SecretRequestStore | undefined;
export function setSecretRequestStore(next: SecretRequestStore | undefined): void {
  secretRequestStore = next;
}
export function getSecretRequestStore(): SecretRequestStore | undefined {
  return secretRequestStore;
}

export function pastedSecretId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
export function pastedSecretCredentialKey(id: string): string {
  return `${PASTED_SECRET_CREDENTIAL_PREFIX}${id}`;
}
export function pastedSecretPlaceholder(id: string): string {
  return `{{secret:${id}}}`;
}

export interface ExtractedPastedSecrets {
  /** The text with each secret replaced by its placeholder. */
  text: string;
  /** The values to store, by id (one entry per distinct value). */
  secrets: Array<{ id: string; value: string }>;
}

/** Replaces credential-looking values (the privacy filter's `secret` detections) with placeholders. */
export function extractPastedSecrets(text: string): ExtractedPastedSecrets {
  const spans = detectPrivacyFilterSpans(text, { categories: ["secret"] }).filter((span) => span.value.length >= 8);
  if (spans.length === 0) return { text, secrets: [] };
  const secrets = new Map<string, string>();
  let result = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    const id = pastedSecretId(span.value);
    secrets.set(id, span.value);
    result += text.slice(cursor, span.start) + pastedSecretPlaceholder(id);
    cursor = span.end;
  }
  return { text: result + text.slice(cursor), secrets: [...secrets].map(([id, value]) => ({ id, value })) };
}

export function pastedSecretIdsIn(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    for (const match of value.matchAll(PLACEHOLDER)) into.add(match[1]!);
  } else if (Array.isArray(value)) {
    for (const item of value) pastedSecretIdsIn(item, into);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) pastedSecretIdsIn(item, into);
  }
  return into;
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)]));
  }
  return value;
}

/** Fills every placeholder of a tool input with its value; ids without a value stay as they are. */
export function fillPastedSecrets(input: unknown, values: ReadonlyMap<string, string>): unknown {
  return mapStrings(input, (text) => text.replace(PLACEHOLDER, (whole, id: string) => values.get(id) ?? whole));
}

/** Puts placeholders back for every filled value, so a tool's output never shows the secret. */
export function maskPastedSecrets(output: unknown, values: ReadonlyMap<string, string>): unknown {
  if (values.size === 0) return output;
  const entries = [...values].sort((a, b) => b[1].length - a[1].length);
  return mapStrings(output, (text) => {
    let masked = text;
    for (const [id, value] of entries) masked = masked.split(value).join(pastedSecretPlaceholder(id));
    return masked;
  });
}

/**
 * Streaming exact-value masker for a process's merged output (row 3241). It is not a text
 * redactor: only the values of this approved call are replaced. A suffix that could still become
 * one of those values in a later chunk is carried, so a value split across chunk boundaries never
 * reaches the writer even partially. Matches are leftmost-longest and deterministic; identical
 * values use the smallest placeholder id. `end()` discards the remaining carry: at EOF it can only
 * be a prefix of a value, and emitting part of a stored value is not safe even when the rest never
 * arrived. Complete shorter values deferred at that boundary become placeholders at EOF; no raw
 * bytes from the ambiguous carry are flushed.
 */
export interface PastedSecretStreamMasker {
  write(chunk: Uint8Array): Uint8Array;
  end(): Uint8Array;
}

export function createPastedSecretStreamMasker(
  values: ReadonlyMap<string, string>,
): PastedSecretStreamMasker {
  interface Pattern {
    id: string;
    placeholder: Buffer;
    value: Buffer;
  }
  // One placeholder per distinct value: the deterministic, smallest id wins.
  const byValue = new Map<string, string>();
  for (const [id, value] of values) {
    if (!value) continue;
    const existing = byValue.get(value);
    if (existing === undefined || id.localeCompare(existing) < 0) byValue.set(value, id);
  }
  const patterns: Pattern[] = [...byValue].map(([value, id]): Pattern => ({
    id,
    placeholder: Buffer.from(pastedSecretPlaceholder(id), "utf8"),
    value: Buffer.from(value, "utf8"),
  }));
  patterns.sort((a, b) => b.value.length - a.value.length || a.id.localeCompare(b.id));
  const longest = patterns[0]?.value.length ?? 0;
  let carry = Buffer.alloc(0);
  let ended = false;

  const findMatch = (buffer: Buffer, from: number): { index: number; pattern: Pattern } | undefined => {
    let best: { index: number; pattern: Pattern } | undefined;
    for (const pattern of patterns) {
      const index = buffer.indexOf(pattern.value, from);
      if (index === -1) continue;
      if (
        !best ||
        index < best.index ||
        (index === best.index &&
          (pattern.value.length > best.pattern.value.length ||
            (pattern.value.length === best.pattern.value.length && pattern.id < best.pattern.id)))
      ) {
        best = { index, pattern };
      }
    }
    return best;
  };

  const heldPrefixBytes = (buffer: Buffer): number => {
    // A proper prefix may overlap a completed shorter pattern, which must wait for that prefix.
    const max = Math.min(longest - 1, buffer.length);
    for (let length = max; length > 0; length -= 1) {
      const suffix = buffer.subarray(buffer.length - length);
      for (const pattern of patterns) {
        if (pattern.value.length > length && pattern.value.subarray(0, length).equals(suffix)) {
          return length;
        }
      }
    }
    return 0;
  };

  const mask = (chunk: Uint8Array): Buffer => {
    let buffer = carry.length === 0 ? Buffer.from(chunk) : Buffer.concat([carry, chunk]);
    carry = Buffer.alloc(0);
    if (patterns.length === 0) return buffer;
    const emitted: Buffer[] = [];
    let cursor = 0;
    let held = heldPrefixBytes(buffer);
    let pendingStart = buffer.length - held;
    for (;;) {
      const match = findMatch(buffer, cursor);
      if (!match) break;
      // A longer value beginning here or earlier may still win after the next chunk.
      if (held > 0 && match.index >= pendingStart) break;
      if (match.index > cursor) emitted.push(buffer.subarray(cursor, match.index));
      emitted.push(match.pattern.placeholder);
      cursor = match.index + match.pattern.value.length;
      if (cursor > pendingStart) {
        held = heldPrefixBytes(buffer.subarray(cursor));
        pendingStart = buffer.length - held;
      }
    }
    const remaining = buffer.subarray(cursor);
    const emit = remaining.subarray(0, remaining.length - held);
    if (emit.length > 0) emitted.push(emit);
    carry = Buffer.from(remaining.subarray(remaining.length - held));
    buffer = Buffer.alloc(0);
    return Buffer.concat(emitted);
  };

  return {
    write(chunk: Uint8Array): Uint8Array {
      if (ended) throw new Error("The pasted-secret output masker has already ended");
      return mask(chunk);
    },
    end(): Uint8Array {
      if (ended) return Buffer.alloc(0);
      ended = true;
      const emitted: Buffer[] = [];
      let cursor = 0;
      for (;;) {
        const match = findMatch(carry, cursor);
        if (!match || match.index !== cursor) break;
        emitted.push(match.pattern.placeholder);
        cursor += match.pattern.value.length;
      }
      // Only placeholders may leave the carry at EOF; its other bytes may be a partial value.
      carry = Buffer.alloc(0);
      return Buffer.concat(emitted);
    },
  };
}

// The agent process asks its Host for a value (set once at startup by the protocol server).
export type PastedSecretResolver = (id: string, projectKey?: string) => Promise<string | undefined>;
let resolver: PastedSecretResolver | undefined;
export function setPastedSecretResolver(next: PastedSecretResolver | undefined): void {
  resolver = next;
}
export function getPastedSecretResolver(): PastedSecretResolver | undefined {
  return resolver;
}
