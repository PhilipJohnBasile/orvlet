// Shared browser-safe validation and schemas for agent-initiated secret requests
// (row 3127, Wave 1E; specs/agent-secret-requests.md). Pure: no Node built-ins, so both
// the renderer UI and the Host / CLI share the exact same bounds, field-name rules,
// delivery rules, and sign-in URL scheme rules.
import { z } from "zod";
import { isValidSecretReference } from "./secret-providers.js";

export const SECRET_REQUEST_LABEL_MAX = 80;
export const SECRET_REQUEST_REASON_MAX = 400;
export const SECRET_REQUEST_PLACEHOLDER_MAX = 160;
export const SECRET_REQUEST_URL_MAX = 2_048;
export const SECRET_REQUEST_VALUE_MAX = 16_384;
export const SECRET_REQUEST_MAX_FIELDS = 10;
export const SECRET_REQUEST_FIELD_NAME_MAX = 64;
export const SECRET_REQUEST_ANSWER_TIMEOUT_MS = 10 * 60 * 1000;

const SECRET_REQUEST_FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const FORBIDDEN_SECRET_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** Safe ASCII identifier for a multi-field secret entry; rejects prototype keys and path segments. */
export function isValidSecretRequestFieldName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= SECRET_REQUEST_FIELD_NAME_MAX &&
    SECRET_REQUEST_FIELD_NAME_PATTERN.test(name) &&
    !FORBIDDEN_SECRET_FIELD_NAMES.has(name)
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * Strictly parses an optional sign-in/setup URL for a secret request card.
 * Allows only `https://` or `http://` loopback hosts (`localhost`, `127.0.0.1`, `[::1]`)
 * with no embedded credentials and no control/format characters. Rejects `javascript:`,
 * `file:`, `data:`, non-loopback `http://`, etc.
 */
export function parseSecretRequestUrl(value: string): URL | undefined {
  if (
    value.length === 0 ||
    value.length > SECRET_REQUEST_URL_MAX ||
    value.trim() !== value ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  ) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password) return undefined;
    if (url.protocol === "https:") return url;
    if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return url;
    return undefined;
  } catch {
    return undefined;
  }
}

export function isValidSecretRequestUrl(value: string): boolean {
  return parseSecretRequestUrl(value) !== undefined;
}

export const secretRequestUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(SECRET_REQUEST_URL_MAX)
  .refine(isValidSecretRequestUrl, {
    message: "Sign-in URL must use https:// or an http:// loopback address without credentials.",
  });

export const secretRequestFieldSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(SECRET_REQUEST_FIELD_NAME_MAX)
      .refine(isValidSecretRequestFieldName, {
        message:
          "Field name must start with a letter, use only ASCII letters, digits, '_' or '-', and avoid reserved property names.",
      }),
    label: z.string().trim().min(1).max(SECRET_REQUEST_LABEL_MAX),
    placeholder: z.string().trim().min(1).max(SECRET_REQUEST_PLACEHOLDER_MAX).optional(),
    /** Masked password input when true or omitted; visible text input (e.g. email) when false. */
    secret: z.boolean().optional(),
  })
  .strict();
export type SecretRequestField = z.infer<typeof secretRequestFieldSchema>;

export const secretRequestFieldsSchema = z
  .array(secretRequestFieldSchema)
  .min(1)
  .max(SECRET_REQUEST_MAX_FIELDS)
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    fields.forEach((field, index) => {
      if (seen.has(field.name)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "name"],
          message: `Duplicate secret request field name "${field.name}".`,
        });
      } else {
        seen.add(field.name);
      }
    });
  });

/** Shared cross-field validation for RequestSecret, request_secret, and secrets.request. */
export function validateSecretRequestOptions(
  input: {
    delivery?: "reference" | "file" | undefined;
    fields?: readonly SecretRequestField[] | undefined;
    value?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const effectiveDelivery = input.delivery ?? "reference";
  if (input.fields !== undefined && effectiveDelivery !== "file") {
    ctx.addIssue({
      code: "custom",
      path: ["fields"],
      message: 'Multi-field secret requests require delivery: "file" and cannot use single-value reference mode.',
    });
  }
  if (input.value !== undefined && input.fields !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["value"],
      message: "Direct value handoff cannot be combined with multi-field requests.",
    });
  }
}

export const secretRequestAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("value"), value: z.string().min(1).max(SECRET_REQUEST_VALUE_MAX) }).strict(),
  z
    .object({
      kind: z.literal("reference"),
      reference: z
        .string()
        .trim()
        .min(1)
        .max(400)
        .refine(isValidSecretReference, {
          message: "Secret reference must use op://vault/item/field or cmd://provider/key.",
        }),
    })
    .strict(),
  z
    .object({
      kind: z.literal("fields"),
      values: z.record(z.string(), z.string().min(1).max(SECRET_REQUEST_VALUE_MAX)),
      references: z
        .record(
          z.string(),
          z
            .string()
            .trim()
            .min(1)
            .max(400)
            .refine(isValidSecretReference, {
              message: "Secret reference must use op://vault/item/field or cmd://provider/key.",
            }),
        )
        .optional(),
    })
    .strict(),
  z.object({ kind: z.literal("declined") }).strict(),
  z.object({ kind: z.literal("cancelled") }).strict(),
  z.object({ kind: z.literal("timeout") }).strict(),
]);
export type SecretRequestStoreAnswer = z.infer<typeof secretRequestAnswerSchema>;

export const secretRequestStoreParamsSchema = z
  .object({
    requestId: z.string().min(1).max(200),
    label: z.string().min(1).max(SECRET_REQUEST_LABEL_MAX),
    reason: z.string().min(1).max(SECRET_REQUEST_REASON_MAX),
    delivery: z.enum(["reference", "file"]),
    projectKey: z.string().min(1).max(4096),
    fields: secretRequestFieldsSchema.optional(),
    url: secretRequestUrlSchema.optional(),
    placeholder: z.string().trim().min(1).max(SECRET_REQUEST_PLACEHOLDER_MAX).optional(),
    answer: secretRequestAnswerSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    validateSecretRequestOptions(value, ctx);
  });
export type SecretRequestStoreParams = z.infer<typeof secretRequestStoreParamsSchema>;

/**
 * Every arm is `.strict()` so no secret plaintext can ever ride along on any response.
 */
export const secretRequestStoreResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      delivery: z.literal("reference"),
      reference: z.string().min(1),
      expiresAt: z.number(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      delivery: z.literal("file"),
      path: z.string().min(1),
      expiresAt: z.number(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      delivery: z.literal("file"),
      files: z
        .record(z.string(), z.string().min(1))
        .refine((entries) => Object.keys(entries).length > 0, { message: "At least one file path is required." }),
      expiresAt: z.number(),
    })
    .strict(),
  z.object({ ok: z.literal(false), note: z.string().min(1) }).strict(),
]);
export type SecretRequestStoreResponse = z.infer<typeof secretRequestStoreResponseSchema>;

export const secretRequestConsumeParamsSchema = z
  .object({ requestId: z.string().min(1).max(200), path: z.string().min(1).max(4096) })
  .strict();
