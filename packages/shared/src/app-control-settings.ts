import { z } from "zod";

// ── Safe settings ──

export const APP_CONTROL_THEMES = ["system", "light", "dim", "dark"] as const;
export const APP_CONTROL_SIDEBAR_SORTS = ["updated", "created", "attention", "manual"] as const;
export const APP_CONTROL_FONT_SIZE_MIN = 12;
export const APP_CONTROL_FONT_SIZE_MAX = 20;

/** The only settings the agent may change. Everything else is refused before any prompt. */
export const APP_CONTROL_SAFE_SETTINGS = {
  theme: z.enum(APP_CONTROL_THEMES),
  font_size: z.number().int().min(APP_CONTROL_FONT_SIZE_MIN).max(APP_CONTROL_FONT_SIZE_MAX),
  task_notifications: z.boolean(),
  notification_sound: z.boolean(),
  sidebar_sort: z.enum(APP_CONTROL_SIDEBAR_SORTS),
} as const;

export type AppControlSettingKey = keyof typeof APP_CONTROL_SAFE_SETTINGS;
export const APP_CONTROL_SETTING_KEYS = Object.keys(APP_CONTROL_SAFE_SETTINGS) as AppControlSettingKey[];

export const appControlSettingsSchema = z
  .object({
    theme: APP_CONTROL_SAFE_SETTINGS.theme.optional(),
    font_size: APP_CONTROL_SAFE_SETTINGS.font_size.optional(),
    task_notifications: APP_CONTROL_SAFE_SETTINGS.task_notifications.optional(),
    notification_sound: APP_CONTROL_SAFE_SETTINGS.notification_sound.optional(),
    sidebar_sort: APP_CONTROL_SAFE_SETTINGS.sidebar_sort.optional(),
  })
  .strict();
export type AppControlSettings = z.infer<typeof appControlSettingsSchema>;

/**
 * Names of settings that only the user may change. They are refused like any other unknown key; the
 * list only gives the model a precise answer instead of "unknown setting".
 */
const PROTECTED_SETTING_WORDS = [
  "permission", "mode", "full_access", "yolo", "approval", "reviewer", "rule", "touch_id",
  "verification", "credential", "api_key", "key", "token", "secret", "password", "provider",
  "model", "sandbox", "network", "proxy", "allowlist", "computer_use", "browser", "mcp",
  "plugin", "hook", "trust", "privacy", "update", "data", "memory", "workflow", "remote", "security",
];

/** `fontSize`, `Font Size` and `font-size` all read as `font_size`. */
export function normalizeAppControlSettingKey(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

export function isAppControlSettingKey(key: string): key is AppControlSettingKey {
  return Object.hasOwn(APP_CONTROL_SAFE_SETTINGS, key);
}

export function isProtectedAppSettingName(key: string): boolean {
  const normalized = normalizeAppControlSettingKey(key);
  return PROTECTED_SETTING_WORDS.some((word) => normalized.split("_").includes(word) || normalized.includes(word));
}

export function describeAppControlSafeSettings(): string {
  return [
    `theme (${APP_CONTROL_THEMES.join(", ")})`,
    `font_size (${APP_CONTROL_FONT_SIZE_MIN}-${APP_CONTROL_FONT_SIZE_MAX})`,
    "task_notifications (true or false)",
    "notification_sound (true or false)",
    `sidebar_sort (${APP_CONTROL_SIDEBAR_SORTS.join(", ")})`,
  ].join(", ");
}

export type AppControlSettingValidation =
  | { ok: true; key: AppControlSettingKey; value: string | number | boolean }
  | { ok: false; message: string };

/** The one check for a requested change; the agent, the Host and the renderer all call it. */
export function validateAppControlSetting(rawKey: unknown, rawValue: unknown): AppControlSettingValidation {
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    return { ok: false, message: `Name a setting. Orvlet's agent may change: ${describeAppControlSafeSettings()}.` };
  }
  const key = normalizeAppControlSettingKey(rawKey);
  if (!isAppControlSettingKey(key)) {
    const shown = rawKey.trim().slice(0, 80);
    return {
      ok: false,
      message: isProtectedAppSettingName(key)
        ? `Orvlet's agent cannot change ${shown}. Only you can change it in Settings. Orvlet's agent may change: ${describeAppControlSafeSettings()}.`
        : `${shown} is not a setting Orvlet's agent may change. It may change: ${describeAppControlSafeSettings()}.`,
    };
  }
  // Models often send numbers and booleans as strings.
  let value: unknown = rawValue;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (key === "font_size" && /^\d+$/.test(text)) value = Number(text);
    else if ((key === "task_notifications" || key === "notification_sound") && (text === "true" || text === "false")) {
      value = text === "true";
    } else value = text;
  }
  const parsed = APP_CONTROL_SAFE_SETTINGS[key].safeParse(value);
  if (!parsed.success) {
    return { ok: false, message: `Invalid value for ${key}. Allowed: ${describeAppControlSafeSettings()}.` };
  }
  return { ok: true, key, value: parsed.data };
}

/** Theme store values for the safe `theme` setting. */
export function appControlThemeToStoreTheme(
  theme: (typeof APP_CONTROL_THEMES)[number],
): "system" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" {
  if (theme === "light") return "orvlet-light";
  if (theme === "dim") return "orvlet-dim";
  if (theme === "dark") return "orvlet-dark";
  return "system";
}

export function storeThemeToAppControlTheme(theme: string): (typeof APP_CONTROL_THEMES)[number] {
  if (theme === "light" || theme === "orvlet-light") return "light";
  if (theme === "dim" || theme === "orvlet-dim") return "dim";
  if (theme === "dark" || theme === "orvlet-dark") return "dark";
  return "system";
}
