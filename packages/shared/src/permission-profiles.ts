/**
 * Permission profiles (specs/permission-profiles.md): built-in profiles, lookup, the policy a
 * profile gives a task or project, and the widening check that decides whether choosing a profile
 * needs the Full access style confirmation.
 *
 * This module is pure: no file system or process access.
 */
import { z } from "zod";
import {
  commandSandboxAllowlist,
  isSandboxedCommandMode,
  permissionProfileIdSchema,
  type CommandSandboxMode,
  type CommandSandboxNetwork,
  type CommandSandboxPolicy,
  type CommandSandboxSettings,
  type PermissionProfile,
} from "./command-sandbox.js";

export const BUILT_IN_PERMISSION_PROFILES: Readonly<Record<string, PermissionProfile>> = Object.freeze({
  "read-only": {
    name: "Read only",
    description: "Commands can read files but change nothing outside temporary folders; no network. Every change asks.",
    mode: "read-only",
    network: "off",
    autoApprove: false,
    approvalMode: "ask",
  },
  workspace: {
    name: "Workspace",
    description: "Edits and sandboxed commands in the project folder run without asking; no network.",
    mode: "workspace-write",
    network: "off",
    autoApprove: true,
    approvalMode: "edit",
  },
  "full-access": {
    name: "Full access",
    description: "No sandbox, and changes run without asking. Use only for tasks you trust completely.",
    mode: "full-access",
    network: "on",
    autoApprove: false,
    approvalMode: "full",
  },
});

export interface PermissionProfileEntry {
  id: string;
  profile: PermissionProfile;
  builtIn: boolean;
}

/** Built-in profiles first, then the user's profiles by name. */
export function listPermissionProfiles(settings: CommandSandboxSettings | undefined): PermissionProfileEntry[] {
  const builtIns = Object.entries(BUILT_IN_PERMISSION_PROFILES).map(([id, profile]) => ({
    id,
    profile,
    builtIn: true,
  }));
  const user = Object.entries(settings?.permissionProfiles ?? {})
    .map(([id, profile]) => ({ id, profile, builtIn: false }))
    .sort((left, right) => left.profile.name.localeCompare(right.profile.name));
  return [...builtIns, ...user];
}

export function findPermissionProfile(
  settings: CommandSandboxSettings | undefined,
  id: string,
): PermissionProfileEntry | undefined {
  const builtIn = BUILT_IN_PERMISSION_PROFILES[id];
  if (builtIn) return { id, profile: builtIn, builtIn: true };
  const profile = settings?.permissionProfiles?.[id];
  return profile ? { id, profile, builtIn: false } : undefined;
}

/**
 * The sandbox policy a profile gives a task or project. The base policy keeps what a profile does
 * not decide (the environment policy); the profile id is recorded as a label.
 */
export function permissionProfilePolicy(
  id: string,
  profile: PermissionProfile,
  base?: Pick<CommandSandboxPolicy, "environment" | "denyRead" | "outsideReads" | "outsideWrites" | "deletions" | "autoReject">,
): CommandSandboxPolicy {
  const denyRead = [...new Set([...(base?.denyRead ?? []), ...(profile.denyRead ?? [])])];
  return {
    mode: profile.mode,
    network: profile.network,
    autoApprove: profile.autoApprove,
    ...(profile.extraWritableRoots?.length ? { extraWritableRoots: [...profile.extraWritableRoots] } : {}),
    ...(profile.allowedDomains?.length ? { allowedDomains: [...profile.allowedDomains] } : {}),
    ...(profile.networkPresets?.length ? { networkPresets: [...profile.networkPresets] } : {}),
    // Deny-read entries only narrow (specs/command-sandbox.md, "Deny-read rules"): the base's stay.
    ...(denyRead.length ? { denyRead } : {}),
    // Approval controls are not profile fields (specs/approval-controls.md): the base's stay.
    ...(base?.outsideReads ? { outsideReads: base.outsideReads } : {}),
    ...(base?.outsideWrites ? { outsideWrites: base.outsideWrites } : {}),
    ...(base?.deletions ? { deletions: base.deletions } : {}),
    ...(base?.autoReject?.length ? { autoReject: [...base.autoReject] } : {}),
    ...(base?.environment ? { environment: base.environment } : {}),
    profile: id,
  };
}

/** A profile built from a policy's sandbox fields ("Save as profile…"). */
export function permissionProfileFromPolicy(
  name: string,
  policy: CommandSandboxPolicy,
  description?: string,
): PermissionProfile {
  return {
    name: name.trim(),
    ...(description?.trim() ? { description: description.trim() } : {}),
    mode: policy.mode,
    network: policy.network,
    autoApprove: policy.autoApprove,
    ...(policy.extraWritableRoots?.length ? { extraWritableRoots: [...policy.extraWritableRoots] } : {}),
    ...(policy.allowedDomains?.length ? { allowedDomains: [...policy.allowedDomains] } : {}),
    ...(policy.networkPresets?.length ? { networkPresets: [...policy.networkPresets] } : {}),
    ...(policy.denyRead?.length ? { denyRead: [...policy.denyRead] } : {}),
  };
}

/** A user profile id derived from a typed name ("My CI" → "my-ci"); undefined when nothing is left. */
export function permissionProfileIdFromName(name: string): string | undefined {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40)
    .replace(/-+$/u, "");
  // A built-in id is reserved; a user profile named like one gets its own id.
  const id = BUILT_IN_PERMISSION_PROFILES[slug] ? `${slug.slice(0, 33)}-custom` : slug;
  return permissionProfileIdSchema.safeParse(id).success ? id : undefined;
}

const MODE_RANK: Record<CommandSandboxMode, number> = { "read-only": 0, "workspace-write": 1, "full-access": 2 };
const NETWORK_RANK: Record<CommandSandboxNetwork, number> = { off: 0, allowlist: 1, on: 2 };

type SandboxFields = Pick<
  CommandSandboxPolicy,
  "mode" | "network" | "autoApprove" | "extraWritableRoots" | "allowedDomains" | "networkPresets"
>;

/**
 * Everything `next` allows that `current` does not, in plain English. Empty when `next` only keeps
 * or narrows what `current` allows (specs/permission-profiles.md, "Widening").
 */
export function permissionProfileWidening(current: SandboxFields, next: SandboxFields): string[] {
  const widening: string[] = [];
  const currentSandboxed = isSandboxedCommandMode(current.mode);
  const nextSandboxed = isSandboxedCommandMode(next.mode);
  if (MODE_RANK[next.mode] > MODE_RANK[current.mode]) {
    widening.push(
      next.mode === "full-access"
        ? "Shell commands run without the sandbox: they can change files anywhere and use the network."
        : "Shell commands can change files in the project folder.",
    );
  }
  if (nextSandboxed && currentSandboxed) {
    if (NETWORK_RANK[next.network] > NETWORK_RANK[current.network]) {
      widening.push(
        next.network === "on"
          ? "Shell commands can use the network."
          : "Shell commands can reach the allowed hosts over the network.",
      );
    } else if (next.network === "allowlist" && current.network === "allowlist") {
      const hosts = newAllowlistEntries(current, next);
      if (hosts.length > 0) widening.push(`Shell commands can reach more hosts: ${hosts.join(", ")}.`);
    }
  }
  if (next.mode === "workspace-write" && current.mode !== "full-access") {
    const currentRoots = new Set(current.mode === "workspace-write" ? (current.extraWritableRoots ?? []) : []);
    const roots = (next.extraWritableRoots ?? []).filter((root) => !currentRoots.has(root));
    if (roots.length > 0) widening.push(`Shell commands can also change files in ${roots.join(", ")}.`);
  }
  const currentAuto = currentSandboxed && current.autoApprove;
  const nextAuto = nextSandboxed && next.autoApprove;
  if (nextAuto && !currentAuto) widening.push("Sandboxed shell commands run without asking.");
  return widening;
}

function newAllowlistEntries(current: SandboxFields, next: SandboxFields): string[] {
  const currentList = commandSandboxAllowlist(current);
  const known = new Set([...currentList.exact, ...currentList.patterns]);
  const nextList = commandSandboxAllowlist(next);
  return [...new Set([...nextList.exact, ...nextList.patterns])].filter((entry) => !known.has(entry));
}

/** What a task keeps as its permission profile (specs/permission-profiles.md, "Per task"). */
export const sessionPermissionProfileSnapshotSchema = z
  .object({
    id: permissionProfileIdSchema,
    name: z.string().min(1).max(60),
    /** The sandbox policy the task uses instead of the project's. */
    policy: z.object({
      mode: z.enum(["read-only", "workspace-write", "full-access"]),
      network: z.enum(["off", "allowlist", "on"]),
      autoApprove: z.boolean(),
      extraWritableRoots: z.array(z.string()).max(32).optional(),
      allowedDomains: z.array(z.string()).max(256).optional(),
      networkPresets: z.array(z.enum(["npm", "pypi", "crates", "github", "go"])).max(16).optional(),
      denyRead: z.array(z.string().min(1).max(4096)).max(64).optional(),
    }),
  })
  .strict();
export type SessionPermissionProfileSnapshot = z.infer<typeof sessionPermissionProfileSnapshotSchema>;

/** createSession's permission profile request (v4 and legacy session/create; additive). */
export const permissionProfileRequestSchema = z
  .object({
    id: permissionProfileIdSchema,
    /** The user confirmed that the profile allows more than the project's settings. */
    allowWidening: z.literal(true).optional(),
  })
  .strict();
export type PermissionProfileRequest = z.infer<typeof permissionProfileRequestSchema>;

/** The conversation snapshot's `config.permissionProfile` (additive). */
export const sessionPermissionProfileStateSchema = z.object({ id: z.string(), name: z.string() });
