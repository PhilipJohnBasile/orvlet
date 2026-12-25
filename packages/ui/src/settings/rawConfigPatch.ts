import { appSettingsPatchSchema, type AppSettings } from "@orvlet/shared";

/** Result of turning the raw settings editor's draft into a settings patch (specs/raw-config-editor.md). */
export type RawConfigPatchResult =
  | { ok: true; patch: Partial<AppSettings>; changedKeys: string[] }
  | { ok: false; error: string };

const KNOWN_SETTING_KEYS: ReadonlySet<string> = new Set(Object.keys(appSettingsPatchSchema.shape));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function listNames(keys: readonly string[]): string {
  return keys.slice(0, 5).join(", ") + (keys.length > 5 ? ` and ${keys.length - 5} more` : "");
}

/**
 * Validates the draft against the settings the editor was opened with (`base`) and returns only the
 * keys the user changed as a patch, so a value changed elsewhere meanwhile (the Work Offline menu
 * item, another window) is never written back. When `live` is given, a key the user changed that
 * was also changed elsewhere since opening is a conflict and nothing is saved. Pure: it never
 * writes. Unknown keys, removed keys, managed keys and invalid values are refused.
 */
export function buildRawConfigPatch(
  base: AppSettings,
  draftText: string,
  managedKeys: readonly string[] = [],
  live?: AppSettings,
): RawConfigPatchResult {
  const current = base;
  let parsed: unknown;
  try {
    parsed = JSON.parse(draftText);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "The configuration must be a JSON object." };
  }

  const unknownKeys = Object.keys(parsed).filter((key) => !KNOWN_SETTING_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return { ok: false, error: `Unknown setting: ${listNames(unknownKeys)}.` };
  }

  const currentRecord = current as unknown as Record<string, unknown>;
  const removedKeys = Object.keys(currentRecord).filter(
    (key) => currentRecord[key] !== undefined && !(key in parsed),
  );
  if (removedKeys.length > 0) {
    return {
      ok: false,
      error: `Settings can't be removed here: ${listNames(removedKeys)}. Change the value instead.`,
    };
  }

  const changedKeys = Object.keys(parsed).filter(
    (key) => !sameValue(parsed[key], currentRecord[key]),
  );
  const managed = new Set(managedKeys);
  const changedManaged = changedKeys.filter((key) => managed.has(key));
  if (changedManaged.length > 0) {
    return { ok: false, error: `Set by your administrator: ${listNames(changedManaged)}.` };
  }

  if (live) {
    const liveRecord = live as unknown as Record<string, unknown>;
    const conflicts = changedKeys.filter((key) => !sameValue(liveRecord[key], currentRecord[key]));
    if (conflicts.length > 0) {
      return {
        ok: false,
        error: `Changed elsewhere while you were editing: ${listNames(conflicts)}. Close the editor and open it again to start from the new values.`,
      };
    }
  }

  const patchInput: Record<string, unknown> = {};
  for (const key of changedKeys) patchInput[key] = parsed[key];
  const validated = appSettingsPatchSchema.safeParse(patchInput);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const name = issue?.path.map(String).join(".") || "configuration";
    return { ok: false, error: `Invalid value for ${name}: ${issue?.message ?? "not accepted"}.` };
  }
  return { ok: true, patch: validated.data as Partial<AppSettings>, changedKeys };
}
