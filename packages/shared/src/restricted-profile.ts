// Restricted profile (specs/restricted-profile.md): one optional high-protection profile that turns
// off the agent's egress routes (web tools, browsing, connectors, embeds, cross-task tools, command
// network) except for narrowly scoped, expiring exceptions the user reviews. Pure: the file format,
// validation, the requirements it implies and every decision for one route. Reading and writing the
// file is `restricted-profile-node.ts`.
import { z } from "zod";
import { APP_CONTROL_TOOL_NAMES } from "./app-control-tool-registry.js";
import { COMPUTER_USE_TOOL_NAMES } from "./computerUse.js";
import { parseInternalReference } from "./internal-references.js";
import type { ManagedRequirements } from "./managed-requirements.js";
import { ANDROID_EMULATOR_TOOL_NAME, IOS_SIMULATOR_TOOL_NAME } from "./mobile-devices.js";
import { urlCarriesCredential } from "./restricted-profile-url.js";
import {
  evaluateWebDomainPolicy,
  normalizeWebDomainPattern,
  webPolicyHostOf,
  type WebDomainPolicyLayer,
} from "./web-domain-policy.js";

export const RESTRICTED_PROFILE_FILE_NAME = "restricted-profile.json";
/** Previous versions of the file, newest last, for "Undo last change" (`rollback`). */
export const RESTRICTED_PROFILE_HISTORY_FILE_NAME = "restricted-profile.json.history";
export const RESTRICTED_PROFILE_VERSION = 1;
export const RESTRICTED_PROFILE_MAX_EXCEPTIONS = 100;
export const RESTRICTED_PROFILE_MAX_HISTORY = 20;
/** An exception lasts at most this long; it must be renewed (added again) after it expires. */
export const RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS = 90;
export const RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const RESTRICTED_PROFILE_EXCEPTION_KINDS = ["web", "connector", "embed"] as const;
export type RestrictedProfileExceptionKind = (typeof RESTRICTED_PROFILE_EXCEPTION_KINDS)[number];

/** Built-in tool servers a `connector` exception may name besides the user's own MCP servers. */
export const RESTRICTED_PROFILE_BUILT_IN_CONNECTORS = ["node_repl", "computer-use", "apple_data"] as const;

const isoTimeSchema = z.string().datetime({ offset: true });
const connectorNameSchema = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/u, {
  message: "a connector is named by its MCP server name (letters, digits, _ . @ -)",
});

export const restrictedProfileExceptionSchema = z
  .object({
    id: z.string().regex(/^rpx-[0-9a-f]{8}$/u),
    kind: z.enum(RESTRICTED_PROFILE_EXCEPTION_KINDS),
    /** A web domain pattern (`web`, `embed`) or an MCP server name (`connector`). */
    target: z.string().trim().min(1).max(253),
    /** Why the user needs it; shown in every review. */
    reason: z.string().trim().min(1).max(300),
    createdAt: isoTimeSchema,
    expiresAt: isoTimeSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const created = Date.parse(value.createdAt);
    const expires = Date.parse(value.expiresAt);
    if (!(expires > created)) {
      context.addIssue({ code: "custom", path: ["expiresAt"], message: "must be after createdAt" });
    } else if (expires - created > RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS * DAY_MS + 60_000) {
      context.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: `an exception lasts at most ${RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS} days`,
      });
    }
    const target = normalizeRestrictedProfileTarget(value.kind, value.target);
    if (!target.ok) context.addIssue({ code: "custom", path: ["target"], message: target.error });
    else if (target.target !== value.target) {
      context.addIssue({ code: "custom", path: ["target"], message: `must be written normalized as "${target.target}"` });
    }
  });
export type RestrictedProfileException = z.infer<typeof restrictedProfileExceptionSchema>;

export const restrictedProfileFileSchema = z
  .object({
    version: z.literal(RESTRICTED_PROFILE_VERSION),
    enabled: z.boolean(),
    updatedAt: isoTimeSchema.optional(),
    exceptions: z.array(restrictedProfileExceptionSchema).max(RESTRICTED_PROFILE_MAX_EXCEPTIONS).default([]),
  })
  .strict()
  .superRefine((value, context) => {
    const ids = new Set<string>();
    value.exceptions.forEach((exception, index) => {
      if (ids.has(exception.id)) context.addIssue({ code: "custom", path: ["exceptions", index, "id"], message: "duplicate id" });
      ids.add(exception.id);
    });
  });
export type RestrictedProfileFile = z.infer<typeof restrictedProfileFileSchema>;

export const EMPTY_RESTRICTED_PROFILE_FILE: RestrictedProfileFile = Object.freeze({
  version: RESTRICTED_PROFILE_VERSION,
  enabled: false,
  exceptions: [],
}) as RestrictedProfileFile;

/** The administrator's part (managed-requirements.json, `restrictedProfile`). */
export const managedRestrictedProfileSchema = z
  .object({
    /** The profile is on for everyone on this computer; the user cannot turn it off. */
    required: z.boolean(),
    /** Whether the user's own exceptions apply (default true). False: no exception applies. */
    userExceptions: z.boolean().optional(),
  })
  .strict();
export type ManagedRestrictedProfile = z.infer<typeof managedRestrictedProfileSchema>;

/**
 * The profile that applies to one decision. `active` is true when the user turned it on, the
 * administrator requires it, or the file exists but cannot be used (fail closed: on, with no
 * exceptions, and `error` says why).
 */
export interface RestrictedProfileState {
  active: boolean;
  filePath: string;
  /** What the file says (false for a missing or invalid file). */
  enabledInFile: boolean;
  requiredByAdministrator: boolean;
  userExceptionsAllowed: boolean;
  /** Every exception in the file, expired ones included (they are shown, never applied). */
  exceptions: readonly RestrictedProfileException[];
  error?: string;
}

export const INACTIVE_RESTRICTED_PROFILE: RestrictedProfileState = Object.freeze({
  active: false,
  filePath: "",
  enabledInFile: false,
  requiredByAdministrator: false,
  userExceptionsAllowed: true,
  exceptions: [],
});

export function parseRestrictedProfileText(
  text: string,
): { ok: true; profile: RestrictedProfileFile } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The restricted profile file is not valid JSON." };
  }
  const parsed = restrictedProfileFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `The restricted profile file is invalid at ${issue?.path.join(".") || "the top level"}: ${issue?.message ?? "not accepted"}.`,
    };
  }
  return { ok: true, profile: parsed.data };
}

export function serializeRestrictedProfile(profile: RestrictedProfileFile): string {
  return `${JSON.stringify(restrictedProfileFileSchema.parse(profile), null, 2)}\n`;
}

/** The state for a read file (`text` undefined: no file) and the administrator's part. */
export function resolveRestrictedProfileState(input: {
  filePath: string;
  text?: string;
  readError?: string;
  managed?: ManagedRestrictedProfile | null;
}): RestrictedProfileState {
  const requiredByAdministrator = input.managed?.required === true;
  const userExceptionsAllowed = input.managed?.userExceptions !== false;
  const base = { filePath: input.filePath, requiredByAdministrator, userExceptionsAllowed };
  if (input.readError) {
    return { ...base, active: true, enabledInFile: false, exceptions: [], error: input.readError };
  }
  if (input.text === undefined) {
    return { ...base, active: requiredByAdministrator, enabledInFile: false, exceptions: [] };
  }
  const parsed = parseRestrictedProfileText(input.text);
  if (!parsed.ok) return { ...base, active: true, enabledInFile: false, exceptions: [], error: parsed.error };
  return {
    ...base,
    active: parsed.profile.enabled || requiredByAdministrator,
    enabledInFile: parsed.profile.enabled,
    exceptions: parsed.profile.exceptions,
  };
}

export function isRestrictedProfileExceptionExpired(exception: RestrictedProfileException, now: number = Date.now()): boolean {
  return Date.parse(exception.expiresAt) <= now;
}

/** Exceptions that apply now: the profile is active, user exceptions are allowed, not expired. */
export function activeRestrictedProfileExceptions(
  state: RestrictedProfileState | null | undefined,
  kind?: RestrictedProfileExceptionKind,
  now: number = Date.now(),
): RestrictedProfileException[] {
  if (!state?.active || !state.userExceptionsAllowed || state.error) return [];
  return state.exceptions.filter(
    (exception) => (!kind || exception.kind === kind) && !isRestrictedProfileExceptionExpired(exception, now),
  );
}

/** Normalizes an exception target for its kind: a domain pattern or an MCP server name. */
export function normalizeRestrictedProfileTarget(
  kind: RestrictedProfileExceptionKind,
  raw: string,
): { ok: true; target: string } | { ok: false; error: string } {
  if (kind === "connector") {
    const parsed = connectorNameSchema.safeParse(raw);
    return parsed.success ? { ok: true, target: parsed.data } : { ok: false, error: parsed.error.issues[0]?.message ?? "invalid connector name" };
  }
  const normalized = normalizeWebDomainPattern(raw);
  return normalized.ok ? { ok: true, target: normalized.pattern } : { ok: false, error: normalized.error };
}

// ── What the profile turns off ──

/** One egress route and what the profile does to it; shown in Settings and `orvlet restricted-profile status`. */
export interface RestrictedProfileRoute {
  id: string;
  label: string;
  effect: string;
  exception?: RestrictedProfileExceptionKind;
}

export const RESTRICTED_PROFILE_ROUTES: readonly RestrictedProfileRoute[] = Object.freeze([
  { id: "web-fetch", label: "WebFetch", effect: "Only hosts with a web exception; never a URL that carries a credential.", exception: "web" },
  { id: "browser-use", label: "Browser Use", effect: "Off unless the node_repl connector has an exception; then it opens only hosts with a web exception.", exception: "web" },
  { id: "web-search", label: "WebSearch", effect: "Off: a search sends the query to a search service." },
  { id: "commands", label: "Commands (Bash, terminals, MCP stdio servers)", effect: "Always in the command sandbox with network off; leaving the sandbox is refused." },
  { id: "permission-mode", label: "Permission mode", effect: "Full access and Auto are not allowed; tasks run in Ask before changes or Accept edits." },
  { id: "connectors", label: "Connectors (MCP servers, Computer Use, Apple data, the Node REPL)", effect: "Not started and not called unless the connector has an exception.", exception: "connector" },
  { id: "cross-task", label: "Cross-task and app control tools", effect: "Off: a task cannot read, start or message other tasks or workers. Agent teams and listing, reading, resuming or amending workflow runs are off too, for a task's own runs and team as well." },
  { id: "devices-remote", label: "Remote execution, simulators and schedules", effect: "Off: RemoteExec, iOS Simulator, Android Emulator, scheduled tasks and plugin changes." },
  { id: "hooks", label: "Hooks", effect: "Off in tasks started while the profile is on." },
  { id: "embeds", label: "Remote images and link previews", effect: "Not loaded unless the host has an embed exception; the app window refuses them below the interface.", exception: "embed" },
]);

/** What the profile never changes; shown next to the routes so the risk is visible. */
export const RESTRICTED_PROFILE_NOT_COVERED: readonly string[] = Object.freeze([
  "Your prompts and the files the agent reads still go to the model provider you chose. Use a model on this Mac (or Work offline) to keep them here.",
  "Your own browsing in the built-in browser, your own terminal and remote projects (their computer reads its own profile) are not changed.",
  "Tasks in the same project still share its files, whiteboards and project memory.",
]);

/** Risk shown with every exception, by kind ("Elevated risk"). */
export function restrictedProfileExceptionRisk(exception: Pick<RestrictedProfileException, "kind" | "target">): string {
  switch (exception.kind) {
    case "web":
      return `Elevated risk: the agent can send data to ${exception.target} in the addresses it opens, and pages there can contain instructions.`;
    case "connector":
      return `Elevated risk: the agent can use every tool of ${exception.target}, including tools that send data out of this Mac.`;
    case "embed":
      return `Elevated risk: loading an image or preview from ${exception.target} tells that site its address, which can carry conversation text.`;
  }
}

export const RESTRICTED_PROFILE_LABEL = "the restricted profile";

const CROSS_TASK_REFUSAL = "Cross-task and app control tools are off: this task cannot reach other tasks, workers or settings.";
const WORKFLOW_RUN_REFUSAL = "Workflow runs can belong to other tasks, so they cannot be listed, read, resumed or amended. TaskOutput still waits for a run this task started.";
const TEAM_REFUSAL = "The team board is shared by every task of this project, so team tools are off.";

const TOOL_REFUSALS: ReadonlyMap<string, string> = new Map<string, string>([
  ["WebSearch", "WebSearch is off: a search sends the query to a search service."],
  ["RemoteExec", "RemoteExec is off."],
  ["SandboxEnv", "Sandbox environment commands are off."],
  [IOS_SIMULATOR_TOOL_NAME, "Simulator control is off."],
  [ANDROID_EMULATOR_TOOL_NAME, "Emulator control is off."],
  ["CronCreate", "Scheduled tasks cannot be created or changed."],
  ["CronUpdate", "Scheduled tasks cannot be created or changed."],
  ["CronDelete", "Scheduled tasks cannot be created or changed."],
  ["PluginManager", "Plugins cannot be installed or changed by the agent."],
  ["SearchSessions", CROSS_TASK_REFUSAL],
  ...["ListWorkflowRuns", "GetWorkflowRun", "ResumeWorkflowRun", "AmendWorkflow"].map((name) => [name, WORKFLOW_RUN_REFUSAL] as const),
  ...["TeamBoard", "TeamChannel", "TeamDispatch", "TeamElect"].map((name) => [name, TEAM_REFUSAL] as const),
  ...Object.values(APP_CONTROL_TOOL_NAMES).map((name) => [name, CROSS_TASK_REFUSAL] as const),
]);
const COMPUTER_USE_TOOLS: ReadonlySet<string> = new Set(Object.values(COMPUTER_USE_TOOL_NAMES));

function refusal(detail: string): string {
  return `Blocked by the restricted profile: ${detail} Review it in Settings → Privacy & data → Restricted profile.`;
}

export function hasConnectorException(state: RestrictedProfileState | null | undefined, serverName: string, now: number = Date.now()): boolean {
  const name = serverName.trim();
  return activeRestrictedProfileExceptions(state, "connector", now).some((exception) => exception.target === name);
}

/** Why the profile refuses a tool by name, or null. MCP calls are decided by {@link restrictedProfileMcpRefusal}. */
export function restrictedProfileToolRefusal(
  state: RestrictedProfileState | null | undefined,
  toolName: string,
  now: number = Date.now(),
): string | null {
  if (!state?.active) return null;
  const fixed = TOOL_REFUSALS.get(toolName);
  if (fixed) return refusal(fixed);
  if (COMPUTER_USE_TOOLS.has(toolName) && !hasConnectorException(state, "computer-use", now)) {
    return refusal("Computer Use is off unless the computer-use connector has an exception.");
  }
  return null;
}

/** The session a call reads, or null for a call that reads no task. */
function sessionReadBy(toolName: string, record: Record<string, unknown>): string | null {
  if (toolName === "ReadSessionContext") return typeof record.sessionId === "string" ? record.sessionId : "";
  const path = toolName === "Read" ? record.file_path : toolName === "Grep" ? record.path : undefined;
  if (typeof path !== "string") return null;
  const parsed = parseInternalReference(path);
  return parsed.ok && (parsed.reference.kind === "task" || parsed.reference.kind === "attachment") ? parsed.reference.sessionId : null;
}

/**
 * Why the profile refuses one call, judged from its input before anything asks the user: a tool it
 * turns off, a read of another task, a WebFetch whose address has no web exception or carries a
 * credential, or a command that asks to leave the sandbox. The tools and handlers check again where
 * they connect. A task reads its own history, so `currentSessionId` is the session making the call;
 * without it every session read counts as another task's.
 */
export function restrictedProfileCallRefusal(
  state: RestrictedProfileState | null | undefined,
  toolName: string,
  input: unknown,
  now: number = Date.now(),
  currentSessionId?: string,
): string | null {
  if (!state?.active) return null;
  const byName = restrictedProfileToolRefusal(state, toolName, now);
  if (byName) return byName;
  const record = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const sessionRead = sessionReadBy(toolName, record);
  if (sessionRead !== null && sessionRead !== currentSessionId) return refusal(CROSS_TASK_REFUSAL);
  if (toolName === "WebFetch" && typeof record.url === "string") {
    const layer = restrictedProfileWebLayer(state, now);
    if (layer) {
      const decision = evaluateWebDomainPolicy({ layers: [layer] }, record.url);
      if (!decision.allowed) return decision.message;
    }
  }
  if ((toolName === "Bash" || toolName === "TerminalStart") && record.dangerouslyDisableSandbox === true) {
    return refusal("commands cannot leave the command sandbox.");
  }
  return null;
}

/** Why the profile refuses a call to (or the start of) an MCP server, or null. */
export function restrictedProfileMcpRefusal(
  state: RestrictedProfileState | null | undefined,
  serverName: string,
  now: number = Date.now(),
): string | null {
  if (!state?.active) return null;
  if (hasConnectorException(state, serverName, now)) return null;
  return refusal(`the connector ${serverName} has no exception.`);
}

/**
 * The requirements the profile adds to the administrator's (specs/managed-policy.md): no Full access
 * or Auto, commands always sandboxed with network off, and only excepted MCP servers start.
 */
export function restrictedProfileRequirements(
  state: RestrictedProfileState,
  now: number = Date.now(),
): ManagedRequirements {
  return {
    version: 1,
    allowedPermissionModes: ["build", "edit"],
    allowedSandboxModes: ["read-only", "workspace-write"],
    allowedSandboxNetwork: ["off"],
    mcpServerAllowlist: [...new Set(activeRestrictedProfileExceptions(state, "connector", now).map((exception) => exception.target))],
    appliedRestrictedProfile: true,
  };
}

function intersect<T extends string>(order: readonly T[], a: readonly T[] | undefined, b: readonly T[] | undefined): T[] | undefined {
  if (!a) return b ? [...b] : undefined;
  if (!b) return [...a];
  const both = order.filter((value) => a.includes(value) && b.includes(value));
  // Two lists without a common value: the least permissive value of the profile's list applies.
  return both.length > 0 ? both : [order.find((value) => b.includes(value)) ?? order[0]!];
}

/** The administrator's requirements narrowed by the profile's; every list is the intersection. */
export function mergeRestrictedProfileRequirements(
  administrator: ManagedRequirements | null | undefined,
  profile: ManagedRequirements,
): ManagedRequirements {
  const admin = administrator ?? { version: 1 as const };
  const mcp =
    admin.mcpServerAllowlist && profile.mcpServerAllowlist
      ? profile.mcpServerAllowlist.filter((name) => admin.mcpServerAllowlist!.includes(name))
      : (admin.mcpServerAllowlist ?? profile.mcpServerAllowlist);
  const merged: ManagedRequirements = {
    ...admin,
    version: 1,
    appliedRestrictedProfile: true,
  };
  const modes = intersect(["build", "edit", "auto", "yolo", "turbo"] as const, admin.allowedPermissionModes, profile.allowedPermissionModes);
  const sandbox = intersect(["read-only", "workspace-write", "full-access"] as const, admin.allowedSandboxModes, profile.allowedSandboxModes);
  const network = intersect(["off", "allowlist", "on"] as const, admin.allowedSandboxNetwork, profile.allowedSandboxNetwork);
  if (modes) merged.allowedPermissionModes = modes;
  if (sandbox) merged.allowedSandboxModes = sandbox;
  if (network) merged.allowedSandboxNetwork = network;
  if (mcp) merged.mcpServerAllowlist = [...mcp];
  return merged;
}

// ── Web and embeds ──

/** The web domain policy layer of an active profile: only web exceptions, nothing else. */
export function restrictedProfileWebLayer(
  state: RestrictedProfileState | null | undefined,
  now: number = Date.now(),
): WebDomainPolicyLayer | null {
  if (!state?.active) return null;
  return {
    scope: "restricted",
    exclusive: true,
    allowedDomains: [...new Set(activeRestrictedProfileExceptions(state, "web", now).map((exception) => exception.target))],
    blockedDomains: [],
  };
}

export { urlCarriesCredential } from "./restricted-profile-url.js";

export type RestrictedEmbedDecision = { allowed: true } | { allowed: false; host: string; message: string };

/** Whether a remote image, media file or link preview may load from `url` under the profile. */
export function restrictedProfileEmbedDecision(
  state: RestrictedProfileState | null | undefined,
  url: string,
  now: number = Date.now(),
): RestrictedEmbedDecision {
  if (!state?.active) return { allowed: true };
  const host = webPolicyHostOf(url);
  if (!host) return { allowed: true };
  const patterns = activeRestrictedProfileExceptions(state, "embed", now).map((exception) => exception.target);
  if (patterns.some((pattern) => hostMatchesPattern(host, pattern)) && !urlCarriesCredential(url)) return { allowed: true };
  return { allowed: false, host, message: `Blocked by the restricted profile: ${host} has no embed exception.` };
}

function hostMatchesPattern(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) return host.endsWith(`.${pattern.slice(2)}`);
  return host === pattern || host.endsWith(`.${pattern}`);
}
