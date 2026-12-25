// Local secret vault with Bitwarden CLI retrieval (row 3241; specs/bitwarden-vault-row3241.md).
// Pure data, validation and the opaque placeholder alias. The Bitwarden CLI process, the
// memory-only session and the encrypted reference index live in the adapter and Host owner.
import { z } from "zod";

export const BITWARDEN_VAULT_CREDENTIAL_PREFIX = "bitwarden-vault:";
export const BITWARDEN_VAULT_INDEX_KEY = `${BITWARDEN_VAULT_CREDENTIAL_PREFIX}index`;
export const BITWARDEN_VAULT_MAX_ENTRIES = 100;
export const BITWARDEN_ITEM_NAME_MAX = 200;
export const BITWARDEN_CUSTOM_FIELD_MAX = 100;
export const BITWARDEN_SESSION_MAX = 4_096;
export const BITWARDEN_VAULT_IDLE_MS = 30 * 60 * 1_000;
export const BITWARDEN_READ_TIMEOUT_MS = 10_000;
export const BITWARDEN_STATUS_TIMEOUT_MS = 5_000;
export const BITWARDEN_MAX_OUTPUT_BYTES = 1_048_576;
export const BITWARDEN_MAX_VALUE_CHARS = 16_384;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u2028\u2029]/u;
const ENTRY_ID = /^[a-f0-9]{16}$/u;

/** The stored field selector: a standard login field or exactly one named custom field. */
export type BitwardenFieldSelector = "password" | "username" | "notes" | `custom:${string}`;

export function isBitwardenItemName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= BITWARDEN_ITEM_NAME_MAX &&
    value.trim() === value &&
    !value.startsWith("-") &&
    !CONTROL_CHARACTERS.test(value)
  );
}

function isCustomFieldName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= BITWARDEN_CUSTOM_FIELD_MAX &&
    value.trim() === value &&
    !CONTROL_CHARACTERS.test(value)
  );
}

export function isBitwardenFieldSelector(value: string): value is BitwardenFieldSelector {
  if (value === "password" || value === "username" || value === "notes") return true;
  if (!value.startsWith("custom:")) return false;
  return isCustomFieldName(value.slice("custom:".length));
}

export function bitwardenFieldLabel(field: BitwardenFieldSelector): string {
  if (field === "password") return "Password";
  if (field === "username") return "Username";
  if (field === "notes") return "Notes";
  return `Custom field: ${field.slice("custom:".length)}`;
}

export function bitwardenVaultPlaceholder(id: string): string {
  if (!ENTRY_ID.test(id)) throw new Error("Invalid Bitwarden reference.");
  return `{{secret:${id}}}`;
}

export const bitwardenVaultEntrySchema = z
  .object({
    id: z.string().regex(ENTRY_ID),
    name: z.string().refine(isBitwardenItemName),
    field: z.string().refine(isBitwardenFieldSelector),
  })
  .strict();
export type BitwardenVaultEntry = z.infer<typeof bitwardenVaultEntrySchema>;

const cliPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(1_000)
  .refine((value) => !CONTROL_CHARACTERS.test(value));

export const bitwardenVaultIndexSchema = z
  .object({
    version: z.literal(2),
    cliPath: cliPathSchema.optional(),
    entries: z.array(bitwardenVaultEntrySchema).max(BITWARDEN_VAULT_MAX_ENTRIES),
  })
  .strict();
export type BitwardenVaultIndex = z.infer<typeof bitwardenVaultIndexSchema>;

export function emptyBitwardenVaultIndex(): BitwardenVaultIndex {
  return { version: 2, entries: [] };
}

export type BitwardenVaultIndexParse =
  | { ok: true; index: BitwardenVaultIndex }
  | { ok: false };

/** Missing state is empty; any unreadable state is a failure, never silently replaced. */
export function parseBitwardenVaultIndex(raw: string | null): BitwardenVaultIndexParse {
  if (raw === null) return { ok: true, index: emptyBitwardenVaultIndex() };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const parsed = bitwardenVaultIndexSchema.safeParse(value);
  if (!parsed.success) return { ok: false };
  const seen = new Set<string>();
  for (const entry of parsed.data.entries) {
    if (seen.has(entry.id)) return { ok: false };
    const reference = JSON.stringify([entry.name, entry.field]);
    if (seen.has(reference)) return { ok: false };
    seen.add(reference);
    seen.add(entry.id);
  }
  return { ok: true, index: parsed.data };
}

/** A session returned by the user's own `bw unlock --raw`; printable, no spaces or controls. */
export function isBitwardenSession(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= BITWARDEN_SESSION_MAX &&
    value.trim() === value &&
    [...value].every((character) => {
      const code = character.codePointAt(0)!;
      return code >= 0x21 && code <= 0x7e;
    })
  );
}

export interface BitwardenVaultStatus {
  /** False on Hosts that cannot own this Mac-only vault. */
  available?: boolean;
  unlocked: boolean;
  /** Epoch milliseconds of the sliding idle expiry; null while locked. */
  expiresAt: number | null;
  entries: number;
  cliPath: string;
  /** False when the saved reference index is unreadable; nothing is resolved or overwritten then. */
  indexReadable: boolean;
}

export interface BitwardenVaultEntryView {
  id: string;
  name: string;
  field: BitwardenFieldSelector;
  placeholder: string;
}

export function bitwardenEntryView(entry: BitwardenVaultEntry): BitwardenVaultEntryView {
  return {
    id: entry.id,
    name: entry.name,
    field: entry.field as BitwardenFieldSelector,
    placeholder: bitwardenVaultPlaceholder(entry.id),
  };
}

export type BitwardenVaultUnlockCode = "invalid-session" | "locked" | "unauthenticated" | "unavailable";

export type BitwardenVaultUnlockResult = { ok: true } | { ok: false; code: BitwardenVaultUnlockCode };

export type BitwardenVaultAddResult = { ok: true; entry: BitwardenVaultEntryView } | { ok: false; message: string };

export type BitwardenVaultWriteResult = { ok: true } | { ok: false; message: string };
