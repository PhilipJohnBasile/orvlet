import { z } from "zod";
import { appSettingsPatchSchema } from "./validationAppSettings.js";
import { MANAGED_REQUIREMENTS_FILE_NAME, managedRequirementsSchema } from "./managed-requirements.js";

/**
 * Managed policy sources (specs/managed-policy.md). Pure: files and the macOS configuration profile
 * are read by `managed-policy-node.ts`. An administrator may deliver the same two documents
 * (`managed-settings.json`, `managed-requirements.json`) as files or as one device-level
 * configuration profile for this preference domain, never both.
 */

/** The preference domain of the desktop app's configuration profile payload. */
export const MANAGED_POLICY_PREFERENCE_DOMAIN = "dev.orvlet.app";
/** Where macOS stores device-level profile payloads. User-level folders below it are never read. */
export const MANAGED_PREFERENCES_DIR = "/Library/Managed Preferences";
export const MANAGED_SETTINGS_FILE_NAME = "managed-settings.json";
export const MANAGED_PREFERENCES_DIR_ENV = "ORVLET_MANAGED_PREFERENCES_DIR";
/** Keys of a profile payload: the two documents. A payload cannot hold null; use a file for that. */
export const MANAGED_PROFILE_KEYS = ["settings", "requirements"] as const;

/** An entry written as `{ "value": X, "locked": true|false }` (and nothing else). */
function asManagedEntry(raw: unknown): { value: unknown; locked: boolean } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes("value") || !keys.includes("locked")) return undefined;
  const entry = raw as { value: unknown; locked: unknown };
  return typeof entry.locked === "boolean" ? { value: entry.value, locked: entry.locked } : undefined;
}

/**
 * Splits a managed-settings document into locked values and unlocked defaults. A plain value is
 * locked (the original format); `{ value, locked }` locks only when `locked` is true.
 */
export function splitManagedSettingsEntries(parsed: Record<string, unknown>): {
  locked: Record<string, unknown>;
  defaults: Record<string, unknown>;
} {
  const locked: Record<string, unknown> = {};
  const defaults: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(parsed)) {
    const entry = asManagedEntry(raw);
    if (!entry) locked[key] = raw;
    else if (entry.locked) locked[key] = entry.value;
    else defaults[key] = entry.value;
  }
  return { locked, defaults };
}

const CAP_RESET_KEYS = ["orvletEngineMemoryLimitBytes", "orvletEngineCacheLimitBytes", "orvletEngineWiredLimitBytes", "orvletEngineFreeMemoryMarginBytes"];

export interface ManagedSettingsAnalysis {
  /** False when the document is not a JSON object: nothing is applied. */
  usable: boolean;
  /** True when a known key has an invalid value: the loader ignores the whole file. */
  voidsFile: boolean;
  locked: Record<string, unknown>;
  defaults: Record<string, unknown>;
  /** Keys this version does not know (ignored) or whose value fails validation. */
  rejectedKeys: string[];
}

/** Validates a managed-settings document the way the loader does, and names every rejected key. */
export function analyzeManagedSettings(doc: unknown): ManagedSettingsAnalysis {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { usable: false, voidsFile: true, locked: {}, defaults: {}, rejectedKeys: [] };
  }
  const { locked, defaults } = splitManagedSettingsEntries(doc as Record<string, unknown>);
  const rejectedKeys: string[] = [];
  let voidsFile = false;
  for (const [key, value] of [...Object.entries(locked), ...Object.entries(defaults)]) {
    const result = appSettingsPatchSchema.safeParse({ [key]: value });
    if (!result.success) {
      rejectedKeys.push(key);
      voidsFile = true;
    } else if (!(key in result.data)) {
      rejectedKeys.push(key); // unknown here: the schema strips it
    } else if (CAP_RESET_KEYS.includes(key) && value === null) {
      // Reset sentinels are user mutation commands, never managed policy values.
      rejectedKeys.push(key);
      voidsFile = true;
    }
  }
  return { usable: true, voidsFile, locked, defaults, rejectedKeys };
}

/** What the settings loader applies: the whole document, or nothing when a known value is invalid. */
export function applyableManagedSettings(analysis: ManagedSettingsAnalysis): {
  policy: Record<string, unknown>;
  defaults: Record<string, unknown>;
} {
  if (!analysis.usable || analysis.voidsFile) return { policy: {}, defaults: {} };
  const policy = appSettingsPatchSchema.parse(analysis.locked) as Record<string, unknown>;
  const defaults = appSettingsPatchSchema.parse(analysis.defaults) as Record<string, unknown>;
  // A key both locked and defaulted is locked.
  for (const key of Object.keys(policy)) delete defaults[key];
  return { policy, defaults };
}

/** The shape of a configuration profile payload (without PayloadType and friends). */
export const managedProfilePayloadSchema = z
  .object({
    settings: z.record(z.string(), z.unknown()).optional(),
    requirements: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** The two documents a profile carries, as the JSON text the file loaders already parse. */
export function managedDocumentsFromProfile(
  payload: unknown,
): { ok: true; settings?: string; requirements?: string } | { ok: false; error: string } {
  const parsed = managedProfilePayloadSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `The configuration profile payload is invalid at ${issue?.path.join(".") || "the top level"}: ${issue?.message ?? "not accepted"}.` };
  }
  return {
    ok: true,
    settings: parsed.data.settings ? JSON.stringify(parsed.data.settings) : undefined,
    requirements: parsed.data.requirements ? JSON.stringify(parsed.data.requirements) : undefined,
  };
}

/** The sentence when a profile and a policy file are both installed. */
export function managedPolicyConflictError(profilePath: string, filePaths: readonly string[]): string {
  return `A configuration profile (${profilePath}) and a policy file (${filePaths.join(", ")}) are both installed. Orvlet does not merge policy sources: remove one.`;
}

/** Plain-language list of what a requirements document does, for `orvlet policy show|check`. */
export function describeManagedRequirements(doc: z.infer<typeof managedRequirementsSchema>): string[] {
  const lines: string[] = [];
  if (doc.allowedPermissionModes) lines.push(`Permission modes allowed: ${doc.allowedPermissionModes.join(", ")}`);
  if (doc.allowedSandboxModes) lines.push(`Command sandbox modes allowed: ${doc.allowedSandboxModes.join(", ")}`);
  if (doc.allowedSandboxNetwork) lines.push(`Command sandbox network allowed: ${doc.allowedSandboxNetwork.join(", ")}`);
  if (doc.mcpServerAllowlist) lines.push(`MCP servers allowed: ${doc.mcpServerAllowlist.length ? doc.mcpServerAllowlist.join(", ") : "none"}`);
  if (doc.allowedProviders) lines.push(`Model providers allowed: ${doc.allowedProviders.length ? doc.allowedProviders.join(", ") : "none"}`);
  if (doc.allowedTextGeneratorProviders) lines.push(`Text generator providers allowed: ${doc.allowedTextGeneratorProviders.length ? doc.allowedTextGeneratorProviders.join(", ") : "none"}`);
  if (doc.allowedTextGeneratorModels) lines.push(`Text generator models allowed: ${doc.allowedTextGeneratorModels.length ? doc.allowedTextGeneratorModels.join(", ") : "none"}`);
  if (doc.plugins) lines.push("Plugin policy: set");
  if (doc.restrictedProfile) lines.push(`Restricted profile required: ${doc.restrictedProfile.required ? "yes" : "no"}`);
  if (doc.hooks) lines.push("Administrator hooks: set");
  if (doc.allowRemoteAccess === false) lines.push("Remote access and LAN sharing: off");
  if (doc.allowWebhookIntake === false) lines.push("Local webhook intake: off");
  if (doc.allowCookieImport === false) lines.push("Chrome cookie import: off");
  if (doc.enablePreviewTunnel === false) lines.push("Preview loopback tunnel: off");
  return lines.length > 0 ? lines : [`${MANAGED_REQUIREMENTS_FILE_NAME} restricts nothing`];
}

// ---- macOS configuration profile template ---------------------------------------------------

function escapeXml(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

/** A JSON value as plist XML, or an error: a property list cannot hold null. */
export function jsonToPlistXml(value: unknown, indent = "\t"): { ok: true; xml: string } | { ok: false; error: string } {
  const nullPath: string[] = [];
  const render = (node: unknown, depth: number, path: string): string => {
    const pad = indent.repeat(depth);
    if (node === null || node === undefined) {
      nullPath.push(path || "(top level)");
      return `${pad}<string></string>`;
    }
    if (typeof node === "boolean") return `${pad}<${node ? "true" : "false"}/>`;
    if (typeof node === "number") {
      return Number.isInteger(node) ? `${pad}<integer>${node}</integer>` : `${pad}<real>${node}</real>`;
    }
    if (typeof node === "string") return `${pad}<string>${escapeXml(node)}</string>`;
    if (Array.isArray(node)) {
      if (node.length === 0) return `${pad}<array/>`;
      return `${pad}<array>\n${node.map((item, index) => render(item, depth + 1, `${path}[${index}]`)).join("\n")}\n${pad}</array>`;
    }
    const entries = Object.entries(node as Record<string, unknown>);
    if (entries.length === 0) return `${pad}<dict/>`;
    const body = entries
      .map(([key, item]) => `${pad}${indent}<key>${escapeXml(key)}</key>\n${render(item, depth + 1, path ? `${path}.${key}` : key)}`)
      .join("\n");
    return `${pad}<dict>\n${body}\n${pad}</dict>`;
  };
  const xml = render(value, 0, "");
  return nullPath.length > 0
    ? { ok: false, error: `A configuration profile cannot hold null (at ${nullPath.join(", ")}); use a policy file for that value.` }
    : { ok: true, xml };
}

export interface ManagedProfileTemplateInput {
  settings?: Record<string, unknown>;
  requirements?: Record<string, unknown>;
  /** Stable identifiers: pass hashes of the content so regenerating the same policy gives the same profile. */
  uuids: { profile: string; payload: string };
}

/** The `.mobileconfig` text: a device-level profile with one payload for the preference domain. */
export function buildManagedProfileTemplate(
  input: ManagedProfileTemplateInput,
): { ok: true; xml: string } | { ok: false; error: string } {
  const payload: Record<string, unknown> = {
    PayloadType: MANAGED_POLICY_PREFERENCE_DOMAIN,
    PayloadVersion: 1,
    PayloadIdentifier: `${MANAGED_POLICY_PREFERENCE_DOMAIN}.policy`,
    PayloadUUID: input.uuids.payload,
    PayloadDisplayName: "Orvlet managed policy",
    ...(input.settings ? { settings: input.settings } : {}),
    ...(input.requirements ? { requirements: input.requirements } : {}),
  };
  const profile = {
    PayloadContent: [payload],
    PayloadDisplayName: "Orvlet managed policy",
    PayloadDescription: "Settings and requirements for Orvlet on this Mac. Install as a device profile.",
    PayloadIdentifier: `${MANAGED_POLICY_PREFERENCE_DOMAIN}.policy.profile`,
    PayloadOrganization: "",
    PayloadScope: "System",
    PayloadType: "Configuration",
    PayloadUUID: input.uuids.profile,
    PayloadVersion: 1,
  };
  const rendered = jsonToPlistXml(profile);
  if (!rendered.ok) return rendered;
  return {
    ok: true,
    xml: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${rendered.xml}\n</plist>\n`,
  };
}
