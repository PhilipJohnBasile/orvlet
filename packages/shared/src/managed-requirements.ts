import { z } from "zod";
import type { CommandSandboxMode, CommandSandboxNetwork, CommandSandboxPolicy } from "./command-sandbox.js";
import { managedRestrictedProfileSchema } from "./restricted-profile.js";

/**
 * Managed requirements (specs/managed-policy.md): an administrator restricts which permission modes,
 * command sandbox modes and network settings may be used, and which MCP servers may start. Pure:
 * the file is read by `managed-requirements-node.ts`.
 */

export const MANAGED_REQUIREMENTS_FILE_NAME = "managed-requirements.json";
export const MANAGED_REQUIREMENTS_FILE_ENV = "ORVLET_MANAGED_REQUIREMENTS_FILE";

/** Permission modes from the least to the most permissive. Plan is always allowed; it only restricts. */
export const MANAGED_PERMISSION_MODE_ORDER = ["build", "edit", "auto", "yolo", "turbo"] as const;
export type ManagedPermissionMode = (typeof MANAGED_PERMISSION_MODE_ORDER)[number];
export const MANAGED_SANDBOX_MODE_ORDER = ["read-only", "workspace-write", "full-access"] as const;
export const MANAGED_SANDBOX_NETWORK_ORDER = ["off", "allowlist", "on"] as const;

const MAX_MCP_ALLOWLIST = 500;
const MAX_PLUGIN_RULES = 500;

/** A plugin id (`<name>@<marketplace>`) or a pattern where `*` matches any run of characters. */
const pluginIdPatternSchema = z.string().trim().min(1).max(300);

/** An organization plugin source the administrator provides (specs/managed-policy.md, "Plugins"). */
export const managedTeamMarketplaceSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("git"), url: z.string().trim().min(1).max(2048), ref: z.string().trim().min(1).max(200).optional() }).strict(),
  z.object({ source: z.literal("github"), repo: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/u), ref: z.string().trim().min(1).max(200).optional() }).strict(),
  z
    .object({
      source: z.literal("directory"),
      path: z.string().trim().min(1).max(4096).refine((value) => value.startsWith("/"), { message: "must be an absolute path" }),
    })
    .strict(),
]);
export type ManagedTeamMarketplace = z.infer<typeof managedTeamMarketplaceSchema>;

export const managedPluginPolicySchema = z
  .object({
    /** This computer's role, set by the administrator; used by rules with `roles`. */
    role: z.string().trim().min(1).max(60).optional(),
    /** Marketplaces added for everyone on this computer, by marketplace id. */
    teamMarketplaces: z
      .record(z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u), managedTeamMarketplaceSchema)
      .refine((value) => Object.keys(value).length <= 50, { message: "at most 50 team marketplaces" })
      .optional(),
    /** Approved plugins; absent means every plugin is approved. A rule with `roles` applies to those roles only. */
    allowed: z
      .array(
        z
          .object({ id: pluginIdPatternSchema, roles: z.array(z.string().trim().min(1).max(60)).min(1).max(50).optional() })
          .strict(),
      )
      .max(MAX_PLUGIN_RULES)
      .optional(),
    /** Revoked plugins: never enabled, installed or loaded, whatever else allows them. */
    revoked: z.array(pluginIdPatternSchema).max(MAX_PLUGIN_RULES).optional(),
  })
  .strict();
export type ManagedPluginPolicy = z.infer<typeof managedPluginPolicySchema>;

/** Hook events an administrator may attach hooks to; the same names as specs/hooks.md, "Events". */
export const MANAGED_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
  "Notification",
  "PreModelSwitch",
  "PostModelSwitch",
  "Interrupt",
  "PostCompact",
  "CwdChanged",
  "FileChanged",
  "InstructionsLoaded",
  "ConfigChange",
  "WorkspaceFolderAdded",
  "StopFailure",
  "TaskCreated",
  "ElicitationResult",
  "PermissionDenied",
  "AssistantDisplay",
] as const;
const MAX_MANAGED_HOOK_MATCHERS = 100;

const managedHookCommonFields = {
  command: z.string().min(1).max(8192),
  enabled: z.boolean().optional(),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
  statusMessage: z.string().max(200).optional(),
  /** Absent means `block`: an administrator's guard fails closed (specs/managed-policy.md, "Managed hooks"). */
  onFailure: z.enum(["allow", "block"]).optional(),
};

export const managedHookSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("command"),
      ...managedHookCommonFields,
      shell: z.union([z.literal(true), z.string().min(1)]).optional(),
      async: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal("process"), ...managedHookCommonFields, args: z.array(z.string()).max(200).optional() }).strict(),
]);

/** Hooks every task on this computer runs (specs/managed-policy.md, "Managed hooks"). */
export const managedHooksSchema = z
  .object({
    timeoutMs: z.number().int().positive().max(600_000).optional(),
    events: z.partialRecord(
      z.enum(MANAGED_HOOK_EVENTS),
      z
        .array(z.object({ matcher: z.string().max(1000).optional(), hooks: z.array(managedHookSchema).min(1).max(50) }).strict())
        .max(MAX_MANAGED_HOOK_MATCHERS),
    ),
  })
  .strict();
export type ManagedHooks = z.infer<typeof managedHooksSchema>;

export const managedRequirementsSchema = z
  .object({
    version: z.literal(1),
    /** Allowed permission modes; absent means every mode. Must allow at least one. */
    allowedPermissionModes: z.array(z.enum(MANAGED_PERMISSION_MODE_ORDER)).min(1).optional(),
    /** Allowed command sandbox modes; absent means every mode. */
    allowedSandboxModes: z.array(z.enum(MANAGED_SANDBOX_MODE_ORDER)).min(1).optional(),
    /** Allowed command sandbox network settings; absent means every setting. */
    allowedSandboxNetwork: z.array(z.enum(MANAGED_SANDBOX_NETWORK_ORDER)).min(1).optional(),
    /**
     * MCP servers that may start, by server name (the key in the MCP settings). Absent means every
     * server. An empty list allows none.
     */
    mcpServerAllowlist: z.array(z.string().trim().min(1).max(200)).max(MAX_MCP_ALLOWLIST).optional(),
    /**
     * External agent ids that may start (specs/external-agents.md, "Administrator controls"); absent
     * means every agent. An agent outside the list shows "Not allowed by your administrator." and keeps
     * its task history. An empty list allows none.
     */
    allowedAgents: z.array(z.string().trim().min(1).max(60)).max(200).optional(),
    /** Model provider ids that may be used; absent means every provider. Stored and exposed to checks. */
    allowedProviders: z.array(z.string().trim().min(1).max(100)).max(200).optional(),
    /** TextGenerator provider kinds or ids allowed for lightweight generation (specs/text-generators.md). */
    allowedTextGeneratorProviders: z.array(z.string().trim().min(1).max(100)).max(200).optional(),
    /** TextGenerator model ids allowed for lightweight generation (specs/text-generators.md). */
    allowedTextGeneratorModels: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
    /** Pinned command and environment per external agent id; the pin replaces the user's command. */
    agentPins: z
      .record(
        z.string().trim().min(1).max(60),
        z
          .object({
            command: z.string().trim().min(1).max(4096).refine((value) => value.startsWith("/"), { message: "must be an absolute path" }).optional(),
            args: z.array(z.string().max(4096)).max(32).optional(),
            env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u), z.string().max(4096)).optional(),
          })
          .strict(),
      )
      .optional(),
    /** Organization plugin sources, approvals and revocations (specs/managed-policy.md, "Plugins"). */
    plugins: managedPluginPolicySchema.optional(),
    /** The restricted profile (specs/restricted-profile.md): required for everyone on this computer. */
    restrictedProfile: managedRestrictedProfileSchema.optional(),
    /** Administrator hooks; guards fail closed by default (specs/managed-policy.md, "Managed hooks"). */
    hooks: managedHooksSchema.optional(),
    /** `false` turns off remote control and LAN/Tailscale sharing and drops paired devices (row 3125). Absent allows. */
    allowRemoteAccess: z.boolean().optional(),
    /** `false` turns off the local webhook intake (row 3125). Absent allows. */
    allowWebhookIntake: z.boolean().optional(),
    /** `false` turns off importing cookies from Chrome (row 3125). Absent allows. */
    allowCookieImport: z.boolean().optional(),
    /** `false` turns off the loopback preview tunnel and kills active tunnel sockets (specs/preview-loopback-tunnel.md). Absent allows. */
    enablePreviewTunnel: z.boolean().optional(),
  })
  .strict();

export type ManagedRequirements = z.infer<typeof managedRequirementsSchema> & {
  /**
   * Set (never by the file) when these are the administrator's requirements narrowed by an active
   * restricted profile (specs/restricted-profile.md), so refusals can name the profile.
   */
  appliedRestrictedProfile?: true;
};

/**
 * The result of reading the requirements file. A file that exists but cannot be used fails closed:
 * `requirements` is {@link FAIL_CLOSED_MANAGED_REQUIREMENTS} and `error` says why.
 */
export interface ManagedRequirementsState {
  /** What applies: the administrator's requirements, narrowed by an active restricted profile. */
  requirements: ManagedRequirements | null;
  filePath?: string;
  error?: string;
  /** The administrator's file alone (set by the combined loader). */
  administrator?: ManagedRequirements | null;
  /** The restricted profile (set by the combined loader). */
  restrictedProfile?: import("./restricted-profile.js").RestrictedProfileState;
}

/** Used when the administrator's file exists but is unreadable or invalid: the least permissive set. */
export const FAIL_CLOSED_MANAGED_REQUIREMENTS: ManagedRequirements = Object.freeze({
  version: 1,
  allowedPermissionModes: ["build"],
  allowedSandboxModes: ["read-only"],
  allowedSandboxNetwork: ["off"],
  mcpServerAllowlist: [],
  allowedAgents: [],
  allowedTextGeneratorProviders: [],
  allowedTextGeneratorModels: [],
  plugins: { allowed: [] },
  allowRemoteAccess: false,
  allowWebhookIntake: false,
  allowCookieImport: false,
  enablePreviewTunnel: false,
}) as ManagedRequirements;

/** Whether the administrator allows an optional feature; absent requirements allow everything. */
export function isManagedFeatureAllowed(
  requirements: ManagedRequirements | null | undefined,
  feature: "remoteAccess" | "webhookIntake" | "cookieImport" | "previewTunnel",
): boolean {
  const value =
    feature === "remoteAccess"
      ? requirements?.allowRemoteAccess
      : feature === "webhookIntake"
        ? requirements?.allowWebhookIntake
        : feature === "cookieImport"
          ? requirements?.allowCookieImport
          : requirements?.enablePreviewTunnel;
  return value !== false;
}

export const NO_MANAGED_REQUIREMENTS: ManagedRequirementsState = Object.freeze({ requirements: null });

export function parseManagedRequirementsText(
  text: string,
): { ok: true; requirements: ManagedRequirements } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The managed requirements file is not valid JSON." };
  }
  const parsed = managedRequirementsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `The managed requirements file is invalid at ${issue?.path.join(".") || "the top level"}: ${issue?.message ?? "not accepted"}.`,
    };
  }
  return { ok: true, requirements: parsed.data };
}

export function isPermissionModeAllowed(
  requirements: ManagedRequirements | null | undefined,
  mode: string,
): boolean {
  const allowed = requirements?.allowedPermissionModes;
  if (!allowed) return true;
  return (allowed as readonly string[]).includes(mode);
}

/**
 * The mode tool calls are checked with: the mode itself when allowed, otherwise the least permissive
 * allowed mode. A mode that is not a managed permission mode (for example a future one) is returned
 * unchanged only when no restriction exists.
 */
export function clampPermissionMode<Mode extends string>(
  requirements: ManagedRequirements | null | undefined,
  mode: Mode,
): Mode | ManagedPermissionMode {
  if (isPermissionModeAllowed(requirements, mode)) return mode;
  const allowed = requirements!.allowedPermissionModes!;
  return MANAGED_PERMISSION_MODE_ORDER.find((candidate) => allowed.includes(candidate)) ?? "build";
}

function leastPermissive<T extends string>(order: readonly T[], allowed: readonly T[] | undefined, value: T): T {
  if (!allowed || allowed.includes(value)) return value;
  return order.find((candidate) => allowed.includes(candidate)) ?? order[0]!;
}

export function isSandboxModeAllowed(
  requirements: ManagedRequirements | null | undefined,
  mode: CommandSandboxMode,
): boolean {
  return requirements?.allowedSandboxModes?.includes(mode) ?? true;
}

export function isSandboxNetworkAllowed(
  requirements: ManagedRequirements | null | undefined,
  network: CommandSandboxNetwork,
): boolean {
  return requirements?.allowedSandboxNetwork?.includes(network) ?? true;
}

/**
 * The effective command sandbox policy under the requirements: a disallowed mode or network setting
 * becomes the least permissive allowed one. Other fields are unchanged.
 */
export function applyManagedSandboxRequirements(
  requirements: ManagedRequirements | null | undefined,
  policy: CommandSandboxPolicy,
): CommandSandboxPolicy {
  if (!requirements) return policy;
  const mode = leastPermissive(MANAGED_SANDBOX_MODE_ORDER, requirements.allowedSandboxModes, policy.mode);
  const network = leastPermissive(
    MANAGED_SANDBOX_NETWORK_ORDER,
    requirements.allowedSandboxNetwork,
    policy.network,
  );
  if (mode === policy.mode && network === policy.network) return policy;
  return { ...policy, mode, network };
}

export function isMcpServerAllowed(
  requirements: ManagedRequirements | null | undefined,
  serverName: string,
): boolean {
  const allowlist = requirements?.mcpServerAllowlist;
  if (!allowlist) return true;
  return allowlist.includes(serverName.trim());
}

export function isExternalAgentAllowed(
  requirements: ManagedRequirements | null | undefined,
  agentId: string,
): boolean {
  const allowed = requirements?.allowedAgents;
  if (!allowed) return true;
  return allowed.includes(agentId.trim());
}

export function isProviderAllowed(
  requirements: ManagedRequirements | null | undefined,
  providerId: string,
): boolean {
  const allowed = requirements?.allowedProviders;
  if (!allowed) return true;
  return allowed.includes(providerId.trim());
}

/** Whether a lightweight TextGenerator config is allowed by administrator provider/model allowlists. */
export function isTextGeneratorAllowed(
  requirements: ManagedRequirements | null | undefined,
  target: { kind: string; id?: string; model: string },
): boolean {
  if (!requirements) return true;
  const kind = target.kind.trim();
  const id = target.id?.trim();
  const model = target.model.trim();
  if (requirements.allowedProviders) {
    const providerMatch =
      requirements.allowedProviders.includes(kind) ||
      (id !== undefined && requirements.allowedProviders.includes(id));
    if (!providerMatch) return false;
  }
  if (requirements.allowedTextGeneratorProviders) {
    const generatorProviderMatch =
      requirements.allowedTextGeneratorProviders.includes(kind) ||
      (id !== undefined && requirements.allowedTextGeneratorProviders.includes(id));
    if (!generatorProviderMatch) return false;
  }
  if (requirements.allowedTextGeneratorModels) {
    if (!requirements.allowedTextGeneratorModels.includes(model)) return false;
  }
  return true;
}

/** The sentence shown for anything the requirements block. */
export const MANAGED_REQUIREMENT_BLOCKED_MESSAGE = "Not allowed by your administrator.";

const PERMISSION_MODE_LABELS: Record<string, string> = {
  build: "Ask before changes",
  edit: "Accept edits",
  auto: "Auto",
  yolo: "Full access",
  turbo: "Turbo",
};

export function permissionModeLabel(mode: string): string {
  return PERMISSION_MODE_LABELS[mode] ?? mode;
}

/** Permission modes the restricted profile never allows (specs/restricted-profile.md). */
const RESTRICTED_PROFILE_BLOCKED_MODES: ReadonlySet<string> = new Set(["auto", "yolo", "turbo"]);

export function permissionModeBlockedMessage(
  mode: string,
  requirements?: Pick<ManagedRequirements, "appliedRestrictedProfile"> | null,
): string {
  if (requirements?.appliedRestrictedProfile && RESTRICTED_PROFILE_BLOCKED_MODES.has(mode)) {
    return `The restricted profile doesn't allow “${permissionModeLabel(mode)}” on this computer.`;
  }
  return `Your administrator doesn't allow “${permissionModeLabel(mode)}” on this computer.`;
}

/**
 * Who limits a sandbox choice: the restricted profile when it is applied and forbids the value
 * (it allows only read-only/workspace-write with network off), otherwise the administrator.
 */
export function sandboxRestrictionAuthority(
  requirements: Pick<ManagedRequirements, "appliedRestrictedProfile"> | null | undefined,
  value: { mode?: CommandSandboxMode; network?: CommandSandboxNetwork },
): "the restricted profile" | "your administrator" {
  if (requirements?.appliedRestrictedProfile && (value.mode === "full-access" || (value.network !== undefined && value.network !== "off"))) {
    return "the restricted profile";
  }
  return "your administrator";
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*");
  return new RegExp(`^${escaped}$`, "u");
}

function matchesPluginPattern(pattern: string, pluginId: string): boolean {
  return globToRegExp(pattern.trim()).test(pluginId);
}

/**
 * Why the administrator's plugin policy blocks a plugin, or undefined when it may be used. A revoked
 * plugin is always blocked; with an `allowed` list, a plugin needs a matching rule for this
 * computer's role (a rule without `roles` applies to every role).
 */
export function managedPluginBlockReason(
  policy: ManagedPluginPolicy | null | undefined,
  pluginId: string,
): string | undefined {
  if (!policy) return undefined;
  if (policy.revoked?.some((pattern) => matchesPluginPattern(pattern, pluginId))) {
    return "Revoked by your administrator.";
  }
  if (!policy.allowed) return undefined;
  const approved = policy.allowed.some(
    (rule) =>
      matchesPluginPattern(rule.id, pluginId) &&
      (!rule.roles || (policy.role !== undefined && rule.roles.includes(policy.role))),
  );
  if (approved) return undefined;
  return policy.role
    ? `Not approved by your administrator for the role “${policy.role}”.`
    : "Not approved by your administrator.";
}
