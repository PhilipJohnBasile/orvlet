/**
 * The Settings and diagnostics page's routes (row 3220, specs/remote-control.md, "Opt-in phone pages"). A
 * small catalog of non-secret settings the phone may view and change, each checked against the administrator's
 * locks on every write; a seven-day list of startup diagnostics read from the Mac's own log files. No key,
 * token or sign-in is ever listed here. Electron-free: the Mac's settings are reached through injected ports.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeNotificationPreferences } from "@orvlet/shared/notification-preferences";
import { gateAdvanced, refuse, reply, type AdvancedHandler } from "./remoteControlPhoneRoutes.js";

type Value = boolean | string | number;

export interface PhoneSettingField {
  /** Dotted path into the settings object, at most one level deep. */
  key: string;
  group: "Environment" | "Providers" | "Notifications" | "Appearance" | "Keyboard" | "Microphone" | "Follow-up" | "Worktrees";
  label: string;
  type: "boolean" | "enum" | "string" | "readonly";
  options?: readonly string[];
  maxLength?: number;
}

export const PHONE_SETTING_FIELDS: readonly PhoneSettingField[] = [
  { key: "offlineMode", group: "Environment", label: "Work offline", type: "boolean" },
  { key: "httpProxyFollowSystem", group: "Environment", label: "Use the system proxy", type: "boolean" },
  { key: "providerAccountPolicy", group: "Providers", label: "New tasks use the account with", type: "enum", options: ["active", "most-quota"] },
  { key: "notificationPreferences.dockBounce", group: "Notifications", label: "Bounce the Dock icon for approvals and questions", type: "boolean" },
  { key: "themePreference", group: "Appearance", label: "Theme", type: "enum", options: ["system", "orvlet-light", "orvlet-dim", "orvlet-dark"] },
  { key: "shortcutBindings", group: "Keyboard", label: "Custom shortcuts (change them on the Mac)", type: "readonly" },
  { key: "selectedMicrophone", group: "Microphone", label: "Microphone", type: "string", maxLength: 200 },
  { key: "voiceDictationEngine", group: "Microphone", label: "Dictation engine", type: "enum", options: ["onDevice", "orvletEngine", "localWhisper", "senseVoice", "granite-speech5", "phonon2", "ming3-asr"] },
  { key: "voiceLanguage", group: "Microphone", label: "Dictation language", type: "string", maxLength: 40 },
  { key: "orvletSendNowMode", group: "Follow-up", label: "Send now while a turn runs", type: "enum", options: ["interrupt", "join"] },
  { key: "gitWorkflow.fetchBeforeCreatingWorktree", group: "Worktrees", label: "Fetch before creating a worktree", type: "boolean" },
  { key: "gitWorkflow.worktreeBranchPrefix", group: "Worktrees", label: "Worktree branch prefix", type: "string", maxLength: 60 },
];

/** Secrets never appear on the page, whatever the catalog says. */
const SECRET_KEY = /(key|token|secret|password|credential|cookie|auth)/iu;

export interface PhoneSettingsDeps {
  read(): Promise<Record<string, unknown>>;
  /** Applies a settings patch with the Mac's own validation. */
  update(patch: Record<string, unknown>): Promise<void>;
  /** Setting keys the administrator locks (top-level names). */
  lockedKeys(): Promise<readonly string[]>;
  /** Startup diagnostics of the last seven days. */
  diagnostics(): Promise<PhoneDiagnostic[]>;
  /** The keys this page keeps in the browser, for the Client storage section. */
  clientStorageKeys?: readonly string[];
}

export interface PhoneDiagnostic {
  at: string;
  level: "info" | "warn" | "error";
  line: string;
}

/**
 * The effective value of a dotted field's parent object. The Mac's settings patch validation requires
 * some parents (notification preferences) complete, so a profile that never stored the object must
 * still read and write its default-filled form, never a one-field fragment (row 3220).
 */
function effectiveParent(head: string, current: unknown): Record<string, unknown> {
  if (head === "notificationPreferences") return { ...normalizeNotificationPreferences(current) };
  return typeof current === "object" && current !== null ? (current as Record<string, unknown>) : {};
}

function readPath(settings: Record<string, unknown>, key: string): unknown {
  const [head, tail] = key.split(".") as [string, string | undefined];
  const top = settings[head];
  if (tail === undefined) return top;
  return effectiveParent(head, top)[tail];
}

function validate(field: PhoneSettingField, value: unknown): { ok: true; value: Value } | { ok: false; message: string } {
  if (field.type === "boolean") return typeof value === "boolean" ? { ok: true, value } : { ok: false, message: "Choose on or off." };
  if (field.type === "enum") return typeof value === "string" && field.options?.includes(value) ? { ok: true, value } : { ok: false, message: "Choose one of the listed values." };
  if (field.type === "string") {
    if (typeof value !== "string" || value.length > (field.maxLength ?? 200) || /[\0\n\r]/u.test(value)) return { ok: false, message: "That text is not valid." };
    return { ok: true, value: value.trim() };
  }
  return { ok: false, message: "Change this on the Mac." };
}

function patchFor(field: PhoneSettingField, settings: Record<string, unknown>, value: Value): Record<string, unknown> {
  const [head, tail] = field.key.split(".") as [string, string | undefined];
  if (tail === undefined) return { [head]: value };
  const current = settings[head];
  return { [head]: { ...effectiveParent(head, current), [tail]: value } };
}

/** Log lines about startup in the last seven days, newest first, already redacted when the Mac wrote them. */
export async function readStartupDiagnostics(logDir: string, now: number): Promise<PhoneDiagnostic[]> {
  const files = (await readdir(logDir).catch(() => [] as string[])).filter((name) => /^\d{4}-\d{2}-\d{2}\.log$/u.test(name)).sort().reverse();
  const cutoff = now - 7 * 24 * 60 * 60_000;
  const out: PhoneDiagnostic[] = [];
  for (const name of files) {
    const day = Date.parse(`${name.slice(0, 10)}T23:59:59`);
    if (Number.isNaN(day) || day < cutoff) continue;
    const text = await readFile(join(logDir, name), "utf8").catch(() => "");
    for (const line of text.split("\n").reverse()) {
      if (!/\[startup\]|startup/iu.test(line)) continue;
      const level = /\b(error|fatal)\b/iu.test(line) ? "error" : /\bwarn(ing)?\b/iu.test(line) ? "warn" : "info";
      out.push({ at: name.slice(0, 10), level, line: line.slice(0, 400) });
      if (out.length >= 300) return out;
    }
  }
  return out;
}

export function createPhoneSettingsHandler(deps: PhoneSettingsDeps): AdvancedHandler {
  return async (context) => {
    const gate = gateAdvanced(context.device, "settings", ["settings:write"]);
    if (gate) return gate;
    const { method, path } = context;
    if (path === "phone/settings" && method === "GET") {
      const [settings, locked] = await Promise.all([deps.read(), deps.lockedKeys()]);
      const fields = PHONE_SETTING_FIELDS.filter((field) => !SECRET_KEY.test(field.key)).map((field) => {
        const raw = readPath(settings, field.key);
        const value = field.type === "readonly" ? `${raw && typeof raw === "object" ? Object.keys(raw).length : 0} customised` : (raw as Value | undefined);
        return { key: field.key, group: field.group, label: field.label, type: field.type, ...(field.options ? { options: field.options } : {}), value: value ?? null, locked: locked.includes(field.key.split(".")[0]!) };
      });
      return reply(200, { fields, clientStorageKeys: deps.clientStorageKeys ?? [] });
    }
    if (path === "phone/settings" && method === "POST") {
      const body = (await context.readJson()) as { key?: unknown; value?: unknown };
      const field = typeof body === "object" && body !== null ? PHONE_SETTING_FIELDS.find((candidate) => candidate.key === body.key) : undefined;
      if (!field || SECRET_KEY.test(field.key)) return refuse(404, "That setting cannot be changed from the phone.");
      if ((await deps.lockedKeys()).includes(field.key.split(".")[0]!)) return refuse(403, "Your administrator set this. It cannot be changed here.");
      const checked = validate(field, body.value);
      if (!checked.ok) return refuse(400, checked.message);
      await deps.update(patchFor(field, await deps.read(), checked.value));
      const after = readPath(await deps.read(), field.key);
      return reply(200, { key: field.key, value: after ?? null });
    }
    if (path === "phone/diagnostics" && method === "GET") return reply(200, { diagnostics: await deps.diagnostics() });
    return null;
  };
}
