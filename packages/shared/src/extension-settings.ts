// Per-extension settings (specs/extensions.md, "Settings file"): `~/.orvlet/cli/extensions.json` on
// the machine that runs the agent. Invalid entries read as the defaults without affecting other
// entries; unknown keys and entries are kept when the file is written.
import { z } from "zod";

export const EXTENSION_SETTINGS_VERSION = 1;
export const EXTENSION_SETTINGS_PATH_SEGMENTS = [".orvlet", "cli", "extensions.json"] as const;
/** Where user extensions live, relative to the home directory. */
export const USER_EXTENSIONS_PATH_SEGMENTS = [".orvlet", "extensions"] as const;
/** Where project extensions live, relative to the project folder. */
export const PROJECT_EXTENSIONS_PATH_SEGMENTS = [".orvlet", "extensions"] as const;

const sourceHashSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/**
 * The user's Allow of one model provider the extension registers, pinned to the extension's source
 * hash (specs/extensions-model-providers.md, "Consent"). An invalid grant reads as absent.
 */
export const extensionModelProviderGrantSchema = z
  .object({ approvedHash: sourceHashSchema })
  .passthrough();
export type ExtensionModelProviderGrant = z.infer<typeof extensionModelProviderGrantSchema>;

/** The provider id an extension registers (specs/extensions-model-providers.md, "Registration"). */
const EXTENSION_MODEL_PROVIDER_LOCAL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export const extensionSettingsEntrySchema = z
  .object({
    enabled: z.boolean().optional(),
    allowToolInterception: z.boolean().optional(),
    /** SHA-256 of a project extension's source when the user enabled it. */
    approvedHash: sourceHashSchema.optional(),
    /** Allowed model providers by provider id; invalid grants are dropped when read. */
    modelProviders: z
      .unknown()
      .optional()
      .transform((grants) => readModelProviderGrants(grants)),
  })
  .passthrough();
export type ExtensionSettingsEntry = z.infer<typeof extensionSettingsEntrySchema>;

const extensionSettingsFileSchema = z
  .object({
    version: z.literal(EXTENSION_SETTINGS_VERSION),
    extensions: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough();

export interface ExtensionSettingsFile {
  /** The parsed file, including keys and entries this version does not know. */
  raw: Record<string, unknown> & { version: 1; extensions: Record<string, unknown> };
  /** Valid entries by extension id. */
  entries: Record<string, ExtensionSettingsEntry>;
}

export const EMPTY_EXTENSION_SETTINGS: ExtensionSettingsFile = Object.freeze({
  raw: { version: EXTENSION_SETTINGS_VERSION, extensions: {} },
  entries: {},
}) as ExtensionSettingsFile;

export type ParsedExtensionSettings =
  | { ok: true; file: ExtensionSettingsFile }
  | { ok: false; error: string };

export function parseExtensionSettingsText(text: string): ParsedExtensionSettings {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The extension settings file is not valid JSON." };
  }
  const parsed = extensionSettingsFileSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: "The extension settings file has an unknown format." };
  }
  const entries: Record<string, ExtensionSettingsEntry> = {};
  for (const [id, value] of Object.entries(parsed.data.extensions)) {
    const entry = extensionSettingsEntrySchema.safeParse(value);
    if (entry.success) entries[id] = entry.data;
  }
  return {
    ok: true,
    file: {
      raw: parsed.data as ExtensionSettingsFile["raw"],
      entries,
    },
  };
}

/** A change to one entry; `null` removes the field. */
export interface ExtensionSettingsPatch {
  enabled?: boolean;
  allowToolInterception?: boolean;
  approvedHash?: string | null;
  /** Allows one model provider for this source hash, or removes its grant with `approvedHash: null`. */
  modelProviderGrant?: { id: string; approvedHash: string | null };
}

function readModelProviderGrants(grants: unknown): Record<string, ExtensionModelProviderGrant> | undefined {
  if (typeof grants !== "object" || grants === null || Array.isArray(grants)) return undefined;
  const valid: Record<string, ExtensionModelProviderGrant> = {};
  for (const [id, value] of Object.entries(grants)) {
    if (!EXTENSION_MODEL_PROVIDER_LOCAL_ID_PATTERN.test(id)) continue;
    const grant = extensionModelProviderGrantSchema.safeParse(value);
    if (grant.success) valid[id] = grant.data;
  }
  return valid;
}

/** Whether the user allowed this model provider for exactly this extension source. */
export function isExtensionModelProviderAllowed(
  entry: ExtensionSettingsEntry | undefined,
  providerId: string,
  sourceHash: string,
): boolean {
  const grant = entry?.modelProviders?.[providerId];
  return grant !== undefined && grant.approvedHash === sourceHash;
}

/** Returns a copy of the file with one entry's known fields changed; everything else is kept. */
export function withExtensionSettingsEntry(
  file: ExtensionSettingsFile,
  id: string,
  patch: ExtensionSettingsPatch,
): ExtensionSettingsFile {
  const previousRaw = file.raw.extensions[id];
  const base: Record<string, unknown> =
    typeof previousRaw === "object" && previousRaw !== null && !Array.isArray(previousRaw)
      ? { ...(previousRaw as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || key === "modelProviderGrant") continue;
    if (value === null) delete base[key];
    else base[key] = value;
  }
  if (patch.modelProviderGrant) {
    const { id, approvedHash } = patch.modelProviderGrant;
    const previousGrants = base.modelProviders;
    // Grants this version cannot read are kept as written, like unknown keys.
    const grants: Record<string, unknown> =
      typeof previousGrants === "object" && previousGrants !== null && !Array.isArray(previousGrants)
        ? { ...(previousGrants as Record<string, unknown>) }
        : {};
    if (approvedHash === null) delete grants[id];
    else grants[id] = { approvedHash };
    if (Object.keys(grants).length > 0) base.modelProviders = grants;
    else delete base.modelProviders;
  }
  const extensions = { ...file.raw.extensions, [id]: base };
  const raw = { ...file.raw, version: EXTENSION_SETTINGS_VERSION, extensions } as ExtensionSettingsFile["raw"];
  const entry = extensionSettingsEntrySchema.safeParse(base);
  const entries = { ...file.entries };
  if (entry.success) entries[id] = entry.data;
  else delete entries[id];
  return { raw, entries };
}

export function serializeExtensionSettings(file: ExtensionSettingsFile): string {
  return `${JSON.stringify(file.raw, null, 2)}\n`;
}
