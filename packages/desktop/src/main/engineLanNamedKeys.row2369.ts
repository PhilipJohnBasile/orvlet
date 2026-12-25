// Further named LAN keys (row 2369, specs/orvlet-engine-lan-sharing.md, "Several named LAN keys"):
// the sealed records Main keeps beside the primary key, the view Settings lists, and the values the
// engine's `extraKeys` takes. A key's text is created here and handed out once; nothing here lists it.
import { z } from "zod";
import {
  ORVLET_ENGINE_LAN_NAMED_KEY_MAX,
  orvletEngineLanKeySchema,
  orvletEngineLanNamedKeyCreateSchema,
  orvletEngineLanNamedKeyNameSchema,
  orvletEngineLanNamedKeyScopeSchema,
  type OrvletEngineLanNamedKey,
} from "@orvlet/shared/orvlet-engine-lan";

/** The OS credential encryption this module seals with; a local shape, so no import cycle with the service. */
export interface LanKeySealing {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

/** One named key as the settings file keeps it: sealed, with a non-secret prefix for the view. */
export const namedKeyRecordSchema = z
  .object({
    name: orvletEngineLanNamedKeyNameSchema,
    prefix: z.string().regex(/^orvlet-lan-[0-9a-f]{8}$/u),
    sealedKey: z.string().max(4096),
    scopes: z.array(orvletEngineLanNamedKeyScopeSchema).min(1).max(2),
  })
  .strict();
export type LanNamedKeyRecord = z.infer<typeof namedKeyRecordSchema>;

/** The engine's `extraKeys` entry: name, plaintext key and scopes. */
export interface LanNamedKeyForStart {
  readonly name: string;
  readonly key: string;
  readonly scopes: readonly string[];
}

/** Name, prefix and scopes for Settings; never a key or its hash. */
export function namedKeyViews(records: readonly LanNamedKeyRecord[]): OrvletEngineLanNamedKey[] {
  return records.map((entry) => ({ name: entry.name, prefix: entry.prefix, scopes: entry.scopes }));
}

/**
 * Seals a new key for `create`. Refuses an empty or duplicate name, the name `primary`, a ninth
 * key, and an OS credential store that cannot give the key back.
 */
export async function sealNamedKey(
  records: readonly LanNamedKeyRecord[],
  create: unknown,
  encryption: LanKeySealing,
  makeKey: () => string,
): Promise<{ record: LanNamedKeyRecord; key: string }> {
  const parsed = orvletEngineLanNamedKeyCreateSchema.safeParse(create);
  if (!parsed.success) throw new Error("Name the key (1 to 40 characters) and choose at least one scope.");
  if (records.length >= ORVLET_ENGINE_LAN_NAMED_KEY_MAX) {
    throw new Error(`A share has at most ${ORVLET_ENGINE_LAN_NAMED_KEY_MAX} named keys. Revoke one first.`);
  }
  if (parsed.data.name === "primary" || records.some((entry) => entry.name === parsed.data.name)) {
    throw new Error(`There is already a LAN key named '${parsed.data.name}'.`);
  }
  const key = makeKey();
  if (!orvletEngineLanKeySchema.safeParse(key).success) throw new Error("A new LAN key could not be made.");
  const sealedKey = await encryption.encrypt(key);
  // Read back before relying on it, so a key that cannot be recovered is never handed out.
  if ((await encryption.decrypt(sealedKey)) !== key) throw new Error("OS credential storage is unavailable.");
  return {
    record: { name: parsed.data.name, prefix: key.slice(0, 19), sealedKey, scopes: parsed.data.scopes },
    key,
  };
}

/** Removes one named key; the others are left untouched. */
export function withoutNamedKey(records: readonly LanNamedKeyRecord[], name: unknown): LanNamedKeyRecord[] {
  const parsed = orvletEngineLanNamedKeyNameSchema.safeParse(name);
  if (!parsed.success) throw new Error("Name the LAN key to revoke.");
  const remaining = records.filter((entry) => entry.name !== parsed.data);
  if (remaining.length === records.length) throw new Error(`There is no LAN key named '${parsed.data}'.`);
  return remaining;
}

/** Decrypts the named keys for `lanSharingStart`; a record that cannot be recovered fails closed. */
export async function namedKeysForStart(
  records: readonly LanNamedKeyRecord[],
  encryption: LanKeySealing,
): Promise<LanNamedKeyForStart[]> {
  const entries: LanNamedKeyForStart[] = [];
  for (const entry of records) {
    const key = await encryption.decrypt(entry.sealedKey);
    if (!orvletEngineLanKeySchema.safeParse(key).success || !key.startsWith(entry.prefix)) {
      throw new Error(`The LAN key '${entry.name}' cannot be read. Revoke it and add it again.`);
    }
    entries.push({ name: entry.name, key, scopes: entry.scopes });
  }
  return entries;
}
