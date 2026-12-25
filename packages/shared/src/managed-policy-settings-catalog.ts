// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Managed-policy manageable settings & requirements catalog (specs/managed-policy.md, WS-2E).
 * Powers `orvlet policy settings` so administrators can inspect every key, type, default, and
 * English description directly from the checked-out Zod schemas. Pure: no I/O.
 */
import type { z } from "zod";
import { appSettingsPatchSchema, appSettingsSchema } from "./validationAppSettings.js";
import { managedRequirementsSchema } from "./managed-requirements.js";

export type ManageablePolicyScope = "settings" | "requirements";

export interface ManageablePolicySettingEntry {
  key: string;
  scope: ManageablePolicyScope;
  type: string;
  defaultValue: unknown;
  description: string;
}

const CURATED_DESCRIPTIONS: Readonly<Record<string, string>> = {
  // Managed requirements keys
  version: "Managed requirements document format version (must be 1).",
  allowedPermissionModes: "Permission modes users may select (build, edit, auto, yolo, turbo); absent allows all.",
  allowedSandboxModes: "Command sandbox modes allowed (read-only, workspace-write, full-access).",
  allowedSandboxNetwork: "Command sandbox network access modes allowed (off, allowlist, on).",
  mcpServerAllowlist: "Allowlist of MCP server names permitted to start; empty array blocks all.",
  allowedAgents: "Allowlist of external agent IDs permitted to start; empty array blocks all.",
  allowedProviders: "Allowlist of model provider IDs permitted for sessions and generators.",
  allowedTextGeneratorProviders: "Allowlist of TextGenerator provider kinds or IDs allowed for lightweight utilities.",
  allowedTextGeneratorModels: "Allowlist of TextGenerator model IDs permitted for lightweight utilities.",
  agentPins: "Administrator-pinned absolute commands, arguments, and environment variables per external agent.",
  plugins: "Organization plugin marketplaces, role-scoped approvals, and revocations.",
  restrictedProfile: "Require the restricted safety profile for every user on this machine.",
  hooks: "Administrator-enforced lifecycle hooks that fail closed by default.",
  allowRemoteAccess: "Allow remote control and LAN/Tailscale sharing (false disables and drops paired devices).",
  allowWebhookIntake: "Allow local webhook intake endpoints (false disables).",
  allowCookieImport: "Allow importing cookies from Chrome into embedded browser sessions (false disables).",
  enablePreviewTunnel: "Allow the loopback preview tunnel over pinned HTTPS peer transport (false disables and closes sockets).",
  // Frequently managed settings keys
  offlineMode: "Disable all non-loopback network requests across Orvlet.",
  networkAuditLog: "Record outbound network requests to the local connection log.",
  sendToOrvletServices: "Allow optional requests to Orvlet services (default false).",
  httpProxy: "Outbound HTTP/HTTPS proxy URL.",
  httpProxyNoProxy: "Comma-separated hosts bypassing the outbound proxy.",
  httpProxyCaCertPath: "Path to a custom CA certificate bundle for proxied connections.",
  updateChannel: "Signed release update channel (stable or preview).",
  updateFeedUrl: "Administrator-controlled release feed mirror URL (honored only from managed policy).",
  automaticUpdateCheckEnabled: "Automatically check the signed release feed for updates.",
  confirmQuitWhileRunning: "Confirm before quitting or closing the last window while tasks run.",
  appLockEnabled: "Require local authentication when opening Orvlet or after idle timeout.",
  appLockIdleMinutes: "Idle minutes before locking Orvlet (1 to 60).",
  requireUserVerificationForHighRiskApprovals: "Require Touch ID or confirmation before high-risk tool approvals.",
  historyPersistence: "Control whether conversation history is saved locally (save-all or none).",
  secureWipeOnDelete: "Overwrite deleted local artifacts and records when removed.",
  computerUseEnabled: "Enable desktop Computer Use automation.",
  browserMemoryEnabled: "Enable local browser memory recording.",
  chronicleEnabled: "Enable local screen memory (Chronicle).",
  maxRemoteEnvironments: "Maximum number of linked remote environments allowed on this machine.",
  textGenerators: "Dedicated lightweight model-API TextGenerators and purpose bindings (titles, commits, PRs, voice cleanup).",
  usageRetentionDays: "Local usage history retention window in days (30, 90, 180, 365, or unlimited).",
  themePreference: "Active appearance mode (system, orvlet-light, orvlet-dim, orvlet-dark).",
  appearancePreferences: "Fonts, color theme, custom local CSS, contrast, motion, and layout preferences.",
};

function describeZodType(schema: z.ZodType): string {
  let current = schema as unknown as { _zod?: { def?: Record<string, unknown> } };
  let nullable = false;
  for (let depth = 0; depth < 8; depth += 1) {
    const def = current._zod?.def;
    if (!def) break;
    const type = String(def.type ?? "");
    if (type === "optional" || type === "default" || type === "catch") {
      current = def.innerType as typeof current;
      continue;
    }
    if (type === "nullable") {
      nullable = true;
      current = def.innerType as typeof current;
      continue;
    }
    if (type === "pipe" && def.out) {
      current = def.out as typeof current;
      continue;
    }
    let label: string;
    if (type === "boolean") label = "boolean";
    else if (type === "string") label = "string";
    else if (type === "number") label = "number";
    else if (type === "literal") {
      const values = Array.isArray(def.values) ? def.values : [def.value];
      label = values.map((v) => JSON.stringify(v)).join(" | ");
    } else if (type === "enum") {
      const entries = def.entries as Record<string, string> | undefined;
      const values = entries ? Object.values(entries) : [];
      label = values.length > 0 && values.length <= 8 ? `enum(${values.join(" | ")})` : "enum";
    } else if (type === "array") {
      const element = def.element as z.ZodType | undefined;
      label = element ? `array<${describeZodType(element)}>` : "array";
    } else if (type === "record") {
      label = "record";
    } else if (type === "object") {
      label = "object";
    } else if (type === "union") {
      const options = (def.options as z.ZodType[] | undefined) ?? [];
      const parts = options.map((opt) => describeZodType(opt));
      label = parts.length > 0 && parts.length <= 6 ? parts.join(" | ") : "union";
    } else {
      label = type || "unknown";
    }
    return nullable ? `${label} | null` : label;
  }
  return nullable ? "unknown | null" : "unknown";
}

function fallbackDescription(key: string, scope: ManageablePolicyScope): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .toLowerCase();
  return scope === "requirements"
    ? `Managed requirement controlling ${words}.`
    : `Managed setting controlling ${words}.`;
}

export function listManageablePolicySettings(options?: {
  scope?: "all" | ManageablePolicyScope;
}): ManageablePolicySettingEntry[] {
  const scope = options?.scope ?? "all";
  const entries: ManageablePolicySettingEntry[] = [];

  if (scope === "all" || scope === "requirements") {
    const booleanAllowGates = new Set([
      "enablePreviewTunnel",
      "allowRemoteAccess",
      "allowWebhookIntake",
      "allowCookieImport",
    ]);
    const reqShape = managedRequirementsSchema.shape as Record<string, z.ZodType>;
    for (const [key, fieldSchema] of Object.entries(reqShape)) {
      if (key === "version") continue;
      entries.push({
        key,
        scope: "requirements",
        type: describeZodType(fieldSchema),
        defaultValue: booleanAllowGates.has(key) ? true : null,
        description: CURATED_DESCRIPTIONS[key] ?? fallbackDescription(key, "requirements"),
      });
    }
  }

  if (scope === "all" || scope === "settings") {
    const defaults = appSettingsSchema.parse({}) as Record<string, unknown>;
    const patchShape = appSettingsPatchSchema.shape as Record<string, z.ZodType>;
    for (const [key, fieldSchema] of Object.entries(patchShape)) {
      entries.push({
        key,
        scope: "settings",
        type: describeZodType(fieldSchema),
        defaultValue: key in defaults ? defaults[key] ?? null : null,
        description: CURATED_DESCRIPTIONS[key] ?? fallbackDescription(key, "settings"),
      });
    }
  }

  return entries.sort((left, right) => {
    if (left.scope !== right.scope) return left.scope === "requirements" ? -1 : 1;
    return left.key.localeCompare(right.key);
  });
}
