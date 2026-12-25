/**
 * Command sandbox settings shared by the agent runtime (which enforces them), the Host (which
 * writes the settings file) and the renderer (which shows and edits them).
 * The behavior is specified in specs/command-sandbox.md.
 *
 * This module is pure: no file system or process access, so it is safe in every environment.
 */
import { approvalControlsPolicyShape, denyReadListSchema } from "./approval-controls-schema.js";
import { z } from "zod";
import { selectedBashShellSchema } from "./selected-bash-shell.js";
import { shellEnvironmentPolicySchema } from "./shell-environment.js";
import { credentialBrokerRuleSchema } from "./credential-broker.js";
import { commandIsolationSchema, isolatedVmResourcesSchema } from "./command-isolation.js";

export const COMMAND_SANDBOX_SETTINGS_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const COMMAND_SANDBOX_SETTINGS_FILE_NAME = "command-sandbox.json";

/** Path segments below the user's home folder. */
export const COMMAND_SANDBOX_SETTINGS_PATH_SEGMENTS = [
  ".orvlet",
  "cli",
  COMMAND_SANDBOX_SETTINGS_FILE_NAME,
] as const;

/** Permission rule id recorded when a Bash command is allowed because it runs in the sandbox. */
export const COMMAND_SANDBOX_AUTO_APPROVE_RULE_ID = "sandbox.autoApprove";

export const commandSandboxModeSchema = z.enum(["read-only", "workspace-write", "full-access"]);
export type CommandSandboxMode = z.infer<typeof commandSandboxModeSchema>;

export const commandSandboxNetworkSchema = z.enum(["off", "allowlist", "on"]);
export type CommandSandboxNetwork = z.infer<typeof commandSandboxNetworkSchema>;

/**
 * Named host sets for network allowlist mode (specs/command-sandbox.md, "Network allowlist").
 * Defined once here; the Settings page and the agent both read this table.
 */
export const COMMAND_SANDBOX_NETWORK_PRESETS = {
  npm: {
    label: "npm",
    hosts: ["registry.npmjs.org", "registry.yarnpkg.com", "*.npmjs.org"],
  },
  pypi: {
    label: "PyPI",
    hosts: ["pypi.org", "files.pythonhosted.org"],
  },
  crates: {
    label: "crates.io",
    hosts: ["crates.io", "index.crates.io", "static.crates.io", "static.rust-lang.org"],
  },
  github: {
    label: "GitHub",
    hosts: [
      "github.com",
      "api.github.com",
      "codeload.github.com",
      "objects.githubusercontent.com",
      "raw.githubusercontent.com",
      "*.githubusercontent.com",
    ],
  },
  go: {
    label: "Go modules",
    hosts: ["proxy.golang.org", "sum.golang.org", "storage.googleapis.com"],
  },
} as const satisfies Record<string, { label: string; hosts: readonly string[] }>;

export const commandSandboxNetworkPresetSchema = z.enum(["npm", "pypi", "crates", "github", "go"]);
export type CommandSandboxNetworkPreset = z.infer<typeof commandSandboxNetworkPresetSchema>;

/** Pseudo tool name of network allowlist approvals and their project permission rules. */
export const NETWORK_ACCESS_TOOL_NAME = "NetworkAccess";

const MAX_HOST_LENGTH = 253;
const HOST_LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/u;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;

/**
 * Normalizes a host the proxy was asked to reach: lower case, no trailing dot, no IPv6 brackets.
 * Returns undefined for anything that is not a plain host name or IP literal.
 */
export function normalizeNetworkHost(value: string): string | undefined {
  let host = value.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.length === 0 || host.length > MAX_HOST_LENGTH) return undefined;
  if (host.includes(":")) return isIpv6Literal(host) ? host : undefined;
  const ipv4 = IPV4.exec(host);
  if (ipv4) return ipv4.slice(1).every((part) => Number(part) <= 255) ? host : undefined;
  const labels = host.split(".");
  return labels.every((label) => HOST_LABEL.test(label)) ? host : undefined;
}

function isIpv6Literal(host: string): boolean {
  return /^[0-9a-f:.]+$/u.test(host) && host.split(":").length >= 3 && host.split(":").length <= 9;
}

/**
 * Normalizes one allowlist entry: an exact host, an IP literal or `*.example.com`. Returns
 * undefined for an invalid entry (a bare `*`, a wildcard over a single label such as `*.com`, a
 * port, path, scheme or user name).
 */
export function normalizeNetworkHostPattern(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith("*.")) {
    const suffix = normalizeNetworkHost(trimmed.slice(2));
    if (!suffix || suffix.includes(":") || IPV4.test(suffix)) return undefined;
    if (!suffix.includes(".")) return undefined;
    return `*.${suffix}`;
  }
  return normalizeNetworkHost(trimmed);
}

/** How an entry matched: `exact` for a listed host, `pattern` for a wildcard. */
export type NetworkHostMatch = "exact" | "pattern";

/** Matches a normalized host against one normalized pattern. */
export function matchNetworkHostPattern(host: string, pattern: string): NetworkHostMatch | undefined {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return host.length > suffix.length && host.endsWith(suffix) ? "pattern" : undefined;
  }
  return host === pattern ? "exact" : undefined;
}

/** Best match of `host` against `patterns` (an exact entry wins over a wildcard). */
export function matchNetworkHost(
  host: string,
  patterns: readonly string[],
): NetworkHostMatch | undefined {
  let found: NetworkHostMatch | undefined;
  for (const raw of patterns) {
    const pattern = normalizeNetworkHostPattern(raw);
    if (!pattern) continue;
    const match = matchNetworkHostPattern(host, pattern);
    if (match === "exact") return "exact";
    if (match) found = match;
  }
  return found;
}

/**
 * Hosts a policy allows without asking. `exact` holds only the user's own exact entries (the only
 * entries that may reach local or private addresses); `patterns` adds wildcards and presets.
 */
export function commandSandboxAllowlist(policy: Pick<CommandSandboxPolicy, "allowedDomains" | "networkPresets">): {
  exact: string[];
  patterns: string[];
} {
  const exact: string[] = [];
  const patterns: string[] = [];
  for (const entry of policy.allowedDomains ?? []) {
    const normalized = normalizeNetworkHostPattern(entry);
    if (!normalized) continue;
    if (normalized.startsWith("*.")) patterns.push(normalized);
    else exact.push(normalized);
  }
  for (const preset of policy.networkPresets ?? []) {
    patterns.push(...COMMAND_SANDBOX_NETWORK_PRESETS[preset].hosts);
  }
  return { exact, patterns };
}

/** Built-in permission profile ids (specs/permission-profiles.md); never stored in the file. */
export const BUILT_IN_PERMISSION_PROFILE_IDS = ["read-only", "workspace", "full-access"] as const;

export const permissionProfileIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u, "must be 1-40 lower-case letters, digits and -");

export const permissionApprovalModeSchema = z.enum(["ask", "edit", "full"]);
export type PermissionApprovalMode = z.infer<typeof permissionApprovalModeSchema>;

const absolutePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value), { message: "must be an absolute path" });

const networkHostPatternSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_HOST_LENGTH + 2)
  .transform((value, context) => {
    const normalized = normalizeNetworkHostPattern(value);
    if (!normalized) {
      context.addIssue({
        code: "custom",
        message: `"${value}" is not a host name, IP address or *.example.com pattern`,
      });
      return z.NEVER;
    }
    return normalized;
  });

export const commandSandboxPolicySchema = z
  .object({
    mode: commandSandboxModeSchema,
    network: commandSandboxNetworkSchema.default("on"),
    /** Explicit user choice: run sandboxed Bash commands without a per-command prompt. */
    autoApprove: z.boolean().default(false),
    /**
     * Explicit user choice (Codex's `on-failure`): when the sandbox blocks a Bash command, ask the
     * user whether to run it once without the sandbox. Never runs it without that answer.
     */
    retryOnDenial: z.boolean().optional(),
    /** Additional folders that Workspace write may modify (absolute paths). */
    extraWritableRoots: z.array(absolutePathSchema).max(32).optional(),
    /** Hosts network allowlist mode allows: exact names, IP literals or `*.example.com`. */
    allowedDomains: z.array(networkHostPatternSchema).max(256).optional(),
    /** Preset host sets network allowlist mode allows. */
    networkPresets: z.array(commandSandboxNetworkPresetSchema).max(16).optional(),
    /** Services the allowlist proxy adds a stored secret for (specs/credential-broker.md). */
    credentialBrokers: z.array(credentialBrokerRuleSchema).max(16).optional(),
    /** Inherited environment of commands, hooks and stdio MCP servers (specs/shell-environment-policy.md). */
    environment: shellEnvironmentPolicySchema.optional(),
    /** The permission profile this policy was applied from (a label; specs/permission-profiles.md). */
    profile: permissionProfileIdSchema.optional(),
    /** Where Bash and terminal commands run (specs/isolated-vm-workspace-v153-row-736.md). */
    isolation: commandIsolationSchema.optional(),
    ...approvalControlsPolicyShape, // specs/approval-controls.md
  })
  .strict();
export type CommandSandboxPolicy = z.infer<typeof commandSandboxPolicySchema>;

/** A named bundle of sandbox settings and a composer approval mode (specs/permission-profiles.md). */
export const permissionProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().trim().max(300).optional(),
    mode: commandSandboxModeSchema,
    network: commandSandboxNetworkSchema.default("off"),
    autoApprove: z.boolean().default(false),
    extraWritableRoots: z.array(absolutePathSchema).max(32).optional(),
    allowedDomains: z.array(networkHostPatternSchema).max(256).optional(),
    networkPresets: z.array(commandSandboxNetworkPresetSchema).max(16).optional(),
    approvalMode: permissionApprovalModeSchema.optional(),
    denyRead: denyReadListSchema, // added to the project's own entries (specs/command-sandbox.md)
  })
  .strict();
export type PermissionProfile = z.infer<typeof permissionProfileSchema>;

const userPermissionProfilesSchema = z
  .record(permissionProfileIdSchema, permissionProfileSchema)
  .refine((profiles) => Object.keys(profiles).length <= 50, { message: "at most 50 permission profiles" })
  .refine(
    (profiles) =>
      Object.keys(profiles).every((id) => !(BUILT_IN_PERMISSION_PROFILE_IDS as readonly string[]).includes(id)),
    { message: "read-only, workspace and full-access are built-in profile ids" },
  );

export const commandSandboxSettingsSchema = z
  .object({
    version: z.literal(COMMAND_SANDBOX_SETTINGS_VERSION),
    /** Shell the Bash tool uses instead of auto-detection (specs/command-sandbox.md). */
    shell: selectedBashShellSchema.optional(),
    default: commandSandboxPolicySchema.optional(),
    /** Keyed by project identity: `workspaceIdentity?.trim() || workspacePath`. */
    projects: z.record(z.string().trim().min(1).max(4096), commandSandboxPolicySchema).optional(),
    /** The user's named permission profiles (specs/permission-profiles.md). */
    permissionProfiles: userPermissionProfilesSchema.optional(),
    /**
     * Private-state guard override (specs/command-sandbox.md, "Orvlet's private state"): absent or
     * `on` keeps the guard on; `off` turns it off for every project.
     */
    privateStateGuard: z.enum(["on", "off"]).optional(),
    /**
     * Projects whose user turned the private-state guard off (specs/command-sandbox.md), keyed by
     * project identity. Only this field is stored; the project's sandbox policy is not copied.
     */
    privateStateGuardOptOuts: z.record(z.string().trim().min(1).max(4096), z.literal(true)).optional(),
    /** Local VM resources for projects that run commands in a VM (specs/isolated-vm-workspace-v153-row-736.md). */
    isolatedVm: isolatedVmResourcesSchema.optional(),
  })
  .strict();
export type CommandSandboxSettings = z.infer<typeof commandSandboxSettingsSchema>;

/** The behavior before this feature existed; used when nothing is configured. */
export const DEFAULT_COMMAND_SANDBOX_POLICY: CommandSandboxPolicy = Object.freeze({
  mode: "full-access",
  network: "on",
  autoApprove: false,
}) as CommandSandboxPolicy;

export const EMPTY_COMMAND_SANDBOX_SETTINGS: CommandSandboxSettings = {
  version: COMMAND_SANDBOX_SETTINGS_VERSION,
};

/** How the current platform can enforce a sandboxed mode. */
export type CommandSandboxEnforcement = "seatbelt" | "bubblewrap" | "none";

/** `task`: the permission profile snapshot of the task (specs/permission-profiles.md). */
export type CommandSandboxPolicySource = "project" | "default" | "builtin" | "task";

/** Project identity rule shared with the rest of the app. */
export function commandSandboxProjectKey(params: {
  workspaceIdentity?: string | null;
  workspacePath?: string | null;
}): string | undefined {
  const identity = params.workspaceIdentity?.trim();
  if (identity) return identity;
  const path = params.workspacePath?.trim();
  return path ? path : undefined;
}

export interface ResolvedCommandSandboxPolicy {
  policy: CommandSandboxPolicy;
  source: CommandSandboxPolicySource;
  /** The key that matched in `projects`, when `source === "project"`. */
  projectKey?: string;
}

/**
 * Resolves the effective policy for a project. `candidateKeys` are tried in order against
 * `projects` (callers pass the identity first, then path spellings of a local workspace).
 */
export function resolveCommandSandboxPolicy(
  settings: CommandSandboxSettings | undefined,
  candidateKeys: readonly (string | undefined)[],
): ResolvedCommandSandboxPolicy {
  const projects = settings?.projects;
  if (projects) {
    for (const key of candidateKeys) {
      if (!key) continue;
      const policy = projects[key];
      if (policy) return { policy, source: "project", projectKey: key };
    }
  }
  if (settings?.default) return { policy: settings.default, source: "default" };
  return { policy: DEFAULT_COMMAND_SANDBOX_POLICY, source: "builtin" };
}

export { resolvePrivateStateGuard, withPrivateStateGuardOptOut } from "./private-state-guard-settings.js";

export function isSandboxedCommandMode(mode: CommandSandboxMode): boolean {
  return mode === "read-only" || mode === "workspace-write";
}

export type ParseCommandSandboxSettingsResult =
  | { ok: true; settings: CommandSandboxSettings }
  | { ok: false; error: string };

/** Parses file contents. An empty or missing file is `EMPTY_COMMAND_SANDBOX_SETTINGS`. */
export function parseCommandSandboxSettingsText(
  text: string | undefined,
): ParseCommandSandboxSettingsResult {
  if (text === undefined || text.trim().length === 0) {
    return { ok: true, settings: EMPTY_COMMAND_SANDBOX_SETTINGS };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `The command sandbox settings file is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = commandSandboxSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "<root>";
    return {
      ok: false,
      error: `The command sandbox settings file is invalid at ${path}: ${issue?.message ?? "unknown error"}`,
    };
  }
  return { ok: true, settings: parsed.data };
}

export function serializeCommandSandboxSettings(settings: CommandSandboxSettings): string {
  return `${JSON.stringify(commandSandboxSettingsSchema.parse(settings), null, 2)}\n`;
}

/** Returns a copy with the project's policy set, or removed when `policy` is null. */
export function withCommandSandboxProjectPolicy(
  settings: CommandSandboxSettings,
  projectKey: string,
  policy: CommandSandboxPolicy | null,
): CommandSandboxSettings {
  const projects = { ...settings.projects };
  if (policy) {
    projects[projectKey] = commandSandboxPolicySchema.parse(policy);
  } else {
    delete projects[projectKey];
  }
  const next: CommandSandboxSettings = { ...settings, version: COMMAND_SANDBOX_SETTINGS_VERSION };
  if (Object.keys(projects).length > 0) next.projects = projects;
  else delete next.projects;
  return next;
}

/** Returns a copy with the user permission profile set, or removed when `profile` is null. */
export function withPermissionProfile(
  settings: CommandSandboxSettings,
  id: string,
  profile: PermissionProfile | null,
): CommandSandboxSettings {
  const profiles = { ...settings.permissionProfiles };
  if (profile) profiles[permissionProfileIdSchema.parse(id)] = permissionProfileSchema.parse(profile);
  else delete profiles[id];
  const next: CommandSandboxSettings = { ...settings, version: COMMAND_SANDBOX_SETTINGS_VERSION };
  if (Object.keys(profiles).length > 0) next.permissionProfiles = profiles;
  else delete next.permissionProfiles;
  return commandSandboxSettingsSchema.parse(next);
}

/** Returns a copy with the default policy set, or removed when `policy` is null. */
export function withCommandSandboxDefaultPolicy(
  settings: CommandSandboxSettings,
  policy: CommandSandboxPolicy | null,
): CommandSandboxSettings {
  const next: CommandSandboxSettings = { ...settings, version: COMMAND_SANDBOX_SETTINGS_VERSION };
  if (policy) next.default = commandSandboxPolicySchema.parse(policy);
  else delete next.default;
  return next;
}

/** Host → renderer view of the settings for one project. */
export interface CommandSandboxSettingsView {
  /** Absolute path of the settings file on the agent's machine. */
  filePath: string;
  settings: CommandSandboxSettings;
  /** Set when the file exists but cannot be used; the agent then runs without a sandbox. */
  error?: string;
  platform: string;
  enforcement: CommandSandboxEnforcement;
  /**
   * Effective policy for the requested project (or the default when none was requested), after
   * managed requirements (specs/managed-policy.md).
   */
  effective: ResolvedCommandSandboxPolicy;
  projectKey?: string;
  /** Whether the private-state guard applies to the requested project (specs/command-sandbox.md). */
  privateStateGuard?: boolean;
  /** The administrator's requirements on this machine; absent or null means none. */
  managedRequirements?: import("./managed-requirements.js").ManagedRequirements | null;
  /** Set when the requirements file exists but cannot be used (the least permissive set applies). */
  managedRequirementsError?: string;
}

export const commandSandboxSettingsRequestSchema = z
  .object({
    workspacePath: z.string().trim().min(1).max(4096).optional(),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();
export type CommandSandboxSettingsRequest = z.infer<typeof commandSandboxSettingsRequestSchema>;

export const commandSandboxSettingsUpdateSchema = z.discriminatedUnion("scope", [
  z
    .object({
      /** The project's private-state guard opt-out (specs/command-sandbox.md); only that field changes. */
      scope: z.literal("privateStateGuard"),
      workspacePath: z.string().trim().min(1).max(4096).optional(),
      workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
      optOut: z.boolean(),
    })
    .strict(),
  z
    .object({
      scope: z.literal("project"),
      workspacePath: z.string().trim().min(1).max(4096).optional(),
      workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
      /** null removes the project's own policy so the default applies. */
      policy: commandSandboxPolicySchema.nullable(),
    })
    .strict(),
  z
    .object({
      scope: z.literal("default"),
      policy: commandSandboxPolicySchema.nullable(),
    })
    .strict(),
  z
    .object({
      scope: z.literal("profile"),
      id: permissionProfileIdSchema,
      /** null deletes the user profile. */
      profile: permissionProfileSchema.nullable(),
    })
    .strict(),
]);
export type CommandSandboxSettingsUpdate = z.infer<typeof commandSandboxSettingsUpdateSchema>;


/** Workspace scope the agent resolves a policy for. */
export interface CommandSandboxScope {
  workspaceRoot?: string;
  workspaceIdentity?: string;
  /**
   * The task's permission profile snapshot (specs/permission-profiles.md). When set it replaces the
   * project's mode, network, hosts, extra writable folders and automatic approval.
   */
  taskPolicy?: CommandSandboxPolicy;
}

/** Effective sandbox state for one workspace, as the agent runtime sees it. */
export interface CommandSandboxState {
  policy: CommandSandboxPolicy;
  source: CommandSandboxPolicySource;
  projectKey?: string;
  enforcement: CommandSandboxEnforcement;
  /** True only when a sandboxed mode is chosen, the platform can enforce it, and the file is valid. */
  enforced: boolean;
  /** The private-state guard applies to this project (specs/command-sandbox.md); absent means on. */
  privateStateGuard?: boolean;
  /** Set when the settings file exists but is invalid; the agent then runs without a sandbox. */
  settingsError?: string;
  /**
   * Real paths of the project's usable additional folders (specs/multi-folder-projects.md). A
   * sandboxed command treats each like the workspace root.
   */
  projectFolders?: readonly string[];
  /** True when managed requirements changed the chosen mode or network (specs/managed-policy.md). */
  managed?: boolean;
  /**
   * What the administrator's requirements allow, when they restrict the sandbox at all
   * (specs/managed-policy.md). Leaving the sandbox needs `full-access` in `modes`; widening the
   * network needs the wider setting in `network`.
   */
  managedLimits?: {
    modes?: readonly CommandSandboxMode[];
    network?: readonly CommandSandboxNetwork[];
    restrictedProfile?: true; // Narrowed by specs/restricted-profile.md: commands must be sandboxed.
  };
}

export function isCommandSandboxAutoApproveActive(state: CommandSandboxState | undefined): boolean {
  return state?.enforced === true && state.policy.autoApprove === true;
}
