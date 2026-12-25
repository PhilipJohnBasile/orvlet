import { z } from "zod";

/**
 * Secret providers (rows 3128, 3201; specs/secret-providers.md): references to secrets the user keeps
 * in their own password manager. Only references and account/command names are stored, never values.
 * Pure.
 */

/** `op://vault/item/field` (optionally `op://vault/item/section/field`): printable, no spaces around segments, bounded. */
const OP_REFERENCE = /^op:\/\/[^/\s\u0000-\u001f]+(?:\/[^/\s\u0000-\u001f][^/\u0000-\u001f]*){1,3}$/u;
/** `cmd://<provider-id>/<lookup-key>`: handled by a user-configured local command provider. */
const CMD_REFERENCE = /^cmd:\/\/([a-z0-9][a-z0-9-]{0,39})\/([^\s\u0000-\u001f]{1,300})$/u;

export function isOnePasswordReference(value: string): boolean {
  return value.length <= 400 && OP_REFERENCE.test(value);
}

export function parseCommandSecretReference(value: string): { providerId: string; key: string } | null {
  if (value.length > 400) return null;
  const match = CMD_REFERENCE.exec(value);
  return match ? { providerId: match[1]!, key: match[2]! } : null;
}

/** True when a value is meant as a secret reference (it starts with a known scheme), valid or not. */
export function looksLikeSecretReference(value: string): boolean {
  return value.startsWith("op://") || value.startsWith("cmd://");
}

/** True when a value is a syntactically valid 1Password (`op://`) or command (`cmd://`) reference. */
export function isValidSecretReference(value: string): boolean {
  return isOnePasswordReference(value) || parseCommandSecretReference(value) !== null;
}

export const SECRET_PROVIDER_KINDS = ["onepassword", "command"] as const;

export const secretReferenceVerificationCodeSchema = z.enum([
  "invalid_syntax",
  "provider_not_configured",
  "provider_unavailable",
  "unresolved",
  "empty_value",
]);
export type SecretReferenceVerificationCode = z.infer<typeof secretReferenceVerificationCodeSchema>;

/**
 * Structured pass/fail diagnostic for pre-save secret reference verification (Wave 1E).
 * Strict schema: never carries or exposes resolved secret plaintext.
 */
export const secretReferenceVerificationResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      kind: z.enum(SECRET_PROVIDER_KINDS),
      providerId: z.string().optional(),
      providerLabel: z.string().optional(),
      message: z.string().min(1),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: secretReferenceVerificationCodeSchema,
      kind: z.enum(SECRET_PROVIDER_KINDS).optional(),
      providerId: z.string().optional(),
      providerLabel: z.string().optional(),
      message: z.string().min(1),
    })
    .strict(),
]);
export type SecretReferenceVerificationResult = z.infer<typeof secretReferenceVerificationResultSchema>;

const providerBase = {
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u),
  label: z.string().trim().min(1).max(80),
};

export const secretProviderSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...providerBase,
      kind: z.literal("onepassword"),
      /** The 1Password account (its sign-in address or short name) passed to `op --account`; empty means the CLI's default. */
      account: z.string().trim().max(200).optional(),
    })
    .strict(),
  z
    .object({
      ...providerBase,
      kind: z.literal("command"),
      /** A local executable run as `<command> read <key>`; no shell, output on stdout is the secret. */
      command: z.string().trim().min(1).max(500),
    })
    .strict(),
]);
export type SecretProvider = z.infer<typeof secretProviderSchema>;

export const secretProvidersSettingSchema = z.array(secretProviderSchema).max(10);

export const SECRET_RESOLVE_TIMEOUT_MS = 45_000;
