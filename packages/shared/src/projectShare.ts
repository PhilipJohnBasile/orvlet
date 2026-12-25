// Runtime-validated messages for member-scoped shared projects (specs/project-share-members-row1478.md):
// the scope the host chose, the state the host's dialog reads, the projections and requests relayed
// between Main and the sharing window, and the member API bodies. Main relays; it owns no task or
// file state.
import { z } from "zod";
import { collabTaskViewSchema, COLLAB_MAX_NAME_CHARS, COLLAB_MAX_PROMPT_CHARS, type CollabPromptOutcome } from "./collab.js";
import { REMOTE_CONTROL_MAX_TITLE_CHARS, type RemoteControlInterfaceOption } from "./remoteControl.js";

export const PROJECT_SHARE_DEFAULT_PORT = 47_833;
export const PROJECT_SHARE_MAX_MEMBERS = 4;
export const PROJECT_SHARE_MAX_TASKS = 8;
export const PROJECT_SHARE_MAX_FILES = 20;
export const PROJECT_SHARE_MAX_BRANCHES_PER_MEMBER = 4;
export const PROJECT_SHARE_MAX_DURATION_MS = 8 * 60 * 60_000;
/** Largest file a member writes; AGENTS.md has its own smaller limit (specs/project-knowledge.md). */
export const PROJECT_SHARE_MAX_WRITE_CHARS = 1024 * 1024;
export const PROJECT_SHARE_MAX_AGENTS_MD_CHARS = 256 * 1024;

/** What a member may do: read, also message and branch, also edit files. */
export const projectShareRoleSchema = z.enum(["read", "chat", "edit"]);
export type ProjectShareRole = z.infer<typeof projectShareRoleSchema>;

export const projectShareFileKindSchema = z.enum(["file", "instructions", "knowledge"]);
export type ProjectShareFileKind = z.infer<typeof projectShareFileKindSchema>;

/**
 * A project-relative POSIX path: no empty or `.`/`..` segment, not absolute, no backslash or NUL.
 * Pure; returns the normalized path or null.
 */
export function normalizeProjectSharePath(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed || trimmed.length > 1024 || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\u0000") || /^[A-Za-z]:/u.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return segments.join("/");
}

const idSchema = z.string().min(1).max(512);
const pathSchema = z
  .string()
  .max(1024)
  .refine((value) => normalizeProjectSharePath(value) === value, "Use a project-relative path.");

export const projectShareTaskRefSchema = z
  .object({ id: idSchema, title: z.string().max(REMOTE_CONTROL_MAX_TITLE_CHARS) })
  .strict();

/** Host → Main: start sharing a project with this scope. */
export const projectShareStartRequestSchema = z
  .object({
    workspaceKey: z.string().min(1).max(4096),
    projectName: z.string().max(200),
    tasks: z.array(projectShareTaskRefSchema).max(PROJECT_SHARE_MAX_TASKS),
    files: z
      .array(z.object({ path: pathSchema, kind: projectShareFileKindSchema }).strict())
      .max(PROJECT_SHARE_MAX_FILES + 12),
    address: z.string().trim().min(1).max(64),
    port: z.number().int().min(1024).max(65_535),
  })
  .strict();
export type ProjectShareStartRequest = z.infer<typeof projectShareStartRequestSchema>;

export interface ProjectShareMemberSummary {
  id: string;
  name: string;
  joinedAt: number;
  role: ProjectShareRole;
  /** The policy person the host bound this member to (specs/role-budget-administration.md). */
  personId?: string;
}

export interface ProjectShareTaskEntry {
  id: string;
  title: string;
  /** Set on a member's branch: the shared task it was branched from. */
  branchOf?: string;
  /** The member a branch belongs to (only that member sees it). */
  ownerId?: string;
  /** The window could not read the task. */
  unavailable?: boolean;
}

export interface ProjectShareSessionView {
  sessionId: string;
  workspaceKey: string;
  projectName: string;
  url: string;
  fingerprint: string;
  invitation: string | null;
  pairing: { code: string; expiresAt: number } | null;
  startedAt: number;
  endsAt: number;
  members: ProjectShareMemberSummary[];
  tasks: ProjectShareTaskEntry[];
  files: Array<{ path: string; kind: ProjectShareFileKind }>;
  ownedHere: boolean;
}

/** Main → renderer: everything the host's dialog shows. */
export interface ProjectShareState {
  interfaces: RemoteControlInterfaceOption[];
  session: ProjectShareSessionView | null;
  starting: boolean;
  error: string | null;
  endedReason: string | null;
}

/** Renderer → Main: the latest redacted projection of one shared task (null: unreadable). */
export const projectShareTaskReportSchema = z
  .object({ sessionId: idSchema, taskId: idSchema, view: collabTaskViewSchema.nullable() })
  .strict();
export type ProjectShareTaskReport = z.infer<typeof projectShareTaskReportSchema>;

const memberIdentitySchema = z
  .object({
    memberId: z.string().min(1).max(128),
    member: z.string().max(COLLAB_MAX_NAME_CHARS + 8),
    /** Set when the host bound the member to a policy person; their runs and policy actions use it. */
    personId: z.string().min(1).max(200).optional(),
  })
  .strict();

const policyRoleSchema = z.enum(["viewer", "member", "admin", "owner"]);
const policyScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace") }).strict(),
  z.object({ kind: z.literal("group"), id: z.string().trim().min(1).max(200) }).strict(),
]);

/** Main → sharing window: a member's action, after Main's scope and role checks. */
export const projectShareRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("message"), requestId: z.string().min(1).max(128), sessionId: idSchema, taskId: idSchema, text: z.string().min(1).max(COLLAB_MAX_PROMPT_CHARS) })
    .merge(memberIdentitySchema)
    .strict(),
  z.object({ kind: z.literal("branch"), requestId: z.string().min(1).max(128), sessionId: idSchema, taskId: idSchema }).merge(memberIdentitySchema).strict(),
  z.object({ kind: z.literal("readFile"), requestId: z.string().min(1).max(128), sessionId: idSchema, path: pathSchema }).merge(memberIdentitySchema).strict(),
  z
    .object({
      kind: z.literal("writeFile"),
      requestId: z.string().min(1).max(128),
      sessionId: idSchema,
      path: pathSchema,
      content: z.string().max(PROJECT_SHARE_MAX_WRITE_CHARS),
      expectedSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .merge(memberIdentitySchema)
    .strict(),
  // Policy actions of a bound member (specs/role-budget-administration.md, "Members").
  z.object({ kind: z.literal("policyView"), requestId: z.string().min(1).max(128), sessionId: idSchema }).merge(memberIdentitySchema).strict(),
  z
    .object({ kind: z.literal("policyRequest"), requestId: z.string().min(1).max(128), sessionId: idSchema, scope: policyScopeSchema, role: policyRoleSchema })
    .merge(memberIdentitySchema)
    .strict(),
  z
    .object({ kind: z.literal("policyDecide"), requestId: z.string().min(1).max(128), sessionId: idSchema, policyRequestId: z.string().min(1).max(200), approve: z.boolean() })
    .merge(memberIdentitySchema)
    .strict(),
  z
    .object({ kind: z.literal("policyWithdraw"), requestId: z.string().min(1).max(128), sessionId: idSchema, policyRequestId: z.string().min(1).max(200) })
    .merge(memberIdentitySchema)
    .strict(),
]);
export type ProjectShareRequest = z.infer<typeof projectShareRequestSchema>;

/** Sharing window → Main: what a relayed request did. */
export const projectShareResultSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    outcome: z.enum(["done", "refused", "stale", "failed", "conflict", "missing"]),
    message: z.string().max(300).optional(),
    /** Branch: the new task. */
    taskId: idSchema.optional(),
    title: z.string().max(REMOTE_CONTROL_MAX_TITLE_CHARS).optional(),
    /** File read/write. */
    content: z.string().max(2 * 1024 * 1024).optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u).nullable().optional(),
    /** Policy view: what the bound person may do and decide (the policy owner's answer). */
    policy: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type ProjectShareResult = z.infer<typeof projectShareResultSchema>;

export const projectShareRoleRequestSchema = z
  .object({ memberId: z.string().min(1).max(128), role: projectShareRoleSchema })
  .strict();
export const projectShareRemoveRequestSchema = z.object({ memberId: z.string().min(1).max(128) }).strict();
/** Host → Main: bind a member to a policy person, or unbind (null). */
export const projectSharePersonRequestSchema = z
  .object({ memberId: z.string().min(1).max(128), personId: z.string().min(1).max(200).nullable() })
  .strict();
export const projectSharePolicyRequestBodySchema = z.object({ scope: policyScopeSchema, role: policyRoleSchema }).strict();
export const projectSharePolicyDecideBodySchema = z.object({ requestId: z.string().min(1).max(200), approve: z.boolean() }).strict();
export const projectSharePolicyWithdrawBodySchema = projectSharePolicyDecideBodySchema.pick({ requestId: true });

// ── Member API bodies (strict) ──

export const projectShareMessageBodySchema = z
  .object({ taskId: idSchema, text: z.string().trim().min(1).max(COLLAB_MAX_PROMPT_CHARS) })
  .strict();
export const projectShareBranchBodySchema = z.object({ taskId: idSchema }).strict();
export const projectShareWriteBodySchema = z
  .object({
    path: z.string().max(1024),
    content: z.string().max(PROJECT_SHARE_MAX_WRITE_CHARS),
    expectedSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();

export type ProjectShareMessageOutcome = CollabPromptOutcome;
