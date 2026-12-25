import { z } from "zod";

/**
 * Internal Usage model identities (rows 3118, 3119; specs/model-cost-and-budgets.md, "Usage view").
 * A pair is not display text and not the filter/map user syntax: a literal model id that contains a
 * slash cannot be confused with a `provider/model` string. These helpers are the single validation
 * and key authority used by the projection and the editor.
 */

export const USAGE_MODEL_IDENTITY_MAX_LENGTH = 200;

/**
 * An internal model identity. `providerId` is null when the snapshot (or an older host) did not
 * report a provider; that unknown identity is distinct from every named provider.
 */
export const usageModelIdentitySchema = z
  .object({
    providerId: z.string().max(USAGE_MODEL_IDENTITY_MAX_LENGTH).nullable(),
    modelId: z.string().min(1).max(USAGE_MODEL_IDENTITY_MAX_LENGTH),
  })
  .strict();
export type UsageModelIdentity = z.infer<typeof usageModelIdentitySchema>;

/** A Map-to choice saved from the editor as two internal identities. */
export const usageModelMappingSchema = z
  .object({
    source: usageModelIdentitySchema,
    target: usageModelIdentitySchema,
  })
  .strict();
export type UsageModelMapping = z.infer<typeof usageModelMappingSchema>;

function hasControlCharacters(value: string): boolean {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  return /[\u0000-\u001f\u007f]/u.test(value);
}

/** The one authoritative model-id text rule used by filter entries, saved identities and targets. */
function isUsableModelIdText(value: string): boolean {
  if (value.length === 0 || value.length > USAGE_MODEL_IDENTITY_MAX_LENGTH) return false;
  if (hasControlCharacters(value)) return false;
  return !value.startsWith("/") && !value.endsWith("/") && !value.includes("//");
}

function isUsableProviderIdText(value: string): boolean {
  if (value.length === 0 || value.length > USAGE_MODEL_IDENTITY_MAX_LENGTH) return false;
  if (hasControlCharacters(value)) return false;
  // A slash in a provider id would make the legacy `provider/model` text ambiguous.
  return !value.includes("/");
}

/** An entry is usable when it is a non-empty, printable model id, optionally `provider/model`. */
export function isValidUsageModelEntry(entry: string): boolean {
  return isUsableModelIdText(entry.trim());
}

/**
 * The same validation for a saved identity. Absolute-path model ids are refused here too, so the
 * editor cannot offer a target that the filter/map parser would reject. This is pure string work.
 */
export function isValidUsageModelIdentity(identity: UsageModelIdentity): boolean {
  if (!isUsableModelIdText(identity.modelId)) return false;
  return identity.providerId === null || isUsableProviderIdText(identity.providerId);
}

export function normalizeUsageModelIdentity(identity: UsageModelIdentity): UsageModelIdentity {
  return { providerId: identity.providerId ? identity.providerId : null, modelId: identity.modelId };
}

/** An unambiguous internal key for React keys, Maps and saved entries. Never shown to the user. */
export function usageModelIdentityKey(identity: UsageModelIdentity): string {
  const normalized = normalizeUsageModelIdentity(identity);
  return JSON.stringify([normalized.providerId, normalized.modelId]);
}

export function usageModelIdentityFromRow(row: {
  modelId: string | null;
  providerId?: string | null;
}): UsageModelIdentity | null {
  if (!row.modelId) return null;
  return { providerId: row.providerId ? row.providerId : null, modelId: row.modelId };
}

/** Display text for the legacy `provider/model` form in messages; not an internal key. */
export function formatUsageModelIdentityReference(identity: UsageModelIdentity): string {
  const normalized = normalizeUsageModelIdentity(identity);
  return normalized.providerId ? `${normalized.providerId}/${normalized.modelId}` : normalized.modelId;
}

/** Accessible source/target label that always names the provider, including the unknown provider. */
export function formatUsageModelIdentityAccessibleName(identity: UsageModelIdentity): string {
  const normalized = normalizeUsageModelIdentity(identity);
  return `${normalized.modelId} (${normalized.providerId ?? "unknown provider"})`;
}
