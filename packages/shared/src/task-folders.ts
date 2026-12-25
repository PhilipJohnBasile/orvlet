/**
 * Coordinated multi-repository task-folder contracts (specs/multi-folder-projects.md, row 3289).
 *
 * Pure and browser-safe: runtime-validated Zod schemas, workspace identity helpers, coordinated
 * branch naming, JSONC/.gitmodules parsers, and SHA-256 hashing for approval-gated worktreeLayout.
 */
import { z } from "zod";
import { isSafeGitRefName } from "./git-ref-name.js";

export const TASK_FOLDERS_STORE_VERSION = 1;
export const PROJECT_TRACKED_REPOSITORIES_MAX = 128;
export const TASK_FOLDER_DEFAULT_REPOSITORIES_MAX = 8;

const MAX_PATH_LENGTH = 4096;
const MAX_IDENTITY_LENGTH = 4096;
const MAX_FOLDER_NAME_LENGTH = 128;
const MAX_TASK_ID_LENGTH = 128;
const MAX_BRANCH_LENGTH = 256;
const BRANCH_COLLISION_ATTEMPTS = 50;

const noNul = (val: string) => !val.includes("\0");
const nonEmptyPathSchema = z.string().trim().min(1).max(MAX_PATH_LENGTH).refine(noNul, "Path must not contain NUL bytes.");
const folderNameSchema = z.string().trim().min(1).max(MAX_FOLDER_NAME_LENGTH).refine(noNul, "Name must not contain NUL bytes.");
const workspaceIdentitySchema = z.string().trim().min(1).max(MAX_IDENTITY_LENGTH).refine(noNul, "Workspace identity must not contain NUL bytes.");
const taskIdSchema = z.string().trim().min(1).max(MAX_TASK_ID_LENGTH).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u, "Task ID contains unsupported characters.");
const branchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BRANCH_LENGTH)
  .refine((val) => noNul(val) && isSafeGitRefName(val), "Invalid Git branch name.");
/** The short name Git receives. The manifest keeps the caller's original spelling. */
export function taskFolderBaseBranchName(value: string): string {
  return value.replace(/^refs\/heads\//u, "").replace(/^origin\//u, "");
}

const storedBaseLabelSchema = z.string().trim().min(1).max(512);
const baseBranchSchema = storedBaseLabelSchema.refine(
  (value) => isSafeGitRefName(value) && isSafeGitRefName(taskFolderBaseBranchName(value)),
  "Invalid Git base branch name.",
);
const gitShaSchema = z.string().trim().regex(/^[0-9a-f]{40,64}$/iu, "Expected a full Git commit object hash.");
const isoTimestampSchema = z.string().trim().min(1).max(64);

export const trackedRepositorySchema = z.strictObject({
  path: nonEmptyPathSchema,
  name: folderNameSchema,
  discovered: z.boolean().optional(),
  addedAt: isoTimestampSchema.optional(),
});
export const TrackedRepositorySchema = trackedRepositorySchema;
export type TrackedRepository = z.infer<typeof trackedRepositorySchema>;

export const discoveredRepositorySchema = z.strictObject({
  path: nonEmptyPathSchema,
  realPath: nonEmptyPathSchema,
  name: folderNameSchema,
  relativePath: z.string().min(1).max(MAX_PATH_LENGTH),
  depth: z.number().int().min(0).max(32),
  relation: z.enum(["root", "child", "sibling"]),
});
export const DiscoveredRepositorySchema = discoveredRepositorySchema;
export type DiscoveredRepository = z.infer<typeof discoveredRepositorySchema>;

export const codeWorkspaceSuggestionSchema = z.strictObject({
  name: folderNameSchema,
  rawPath: z.string().trim().min(1).max(MAX_PATH_LENGTH),
  resolvedPath: nonEmptyPathSchema,
  realPath: nonEmptyPathSchema.nullable(),
  exists: z.boolean(),
  isDirectory: z.boolean(),
  isGitRepository: z.boolean(),
  isLinkedWorktree: z.boolean(),
  insideWorkspaceRoot: z.boolean(),
  sourceWorkspaceFile: nonEmptyPathSchema,
});
export const CodeWorkspaceSuggestionSchema = codeWorkspaceSuggestionSchema;
export type CodeWorkspaceSuggestion = z.infer<typeof codeWorkspaceSuggestionSchema>;

export const taskFolderRepoMemberSchema = z.strictObject({
  name: folderNameSchema,
  repositoryPath: nonEmptyPathSchema,
  repositoryIdentity: workspaceIdentitySchema,
  worktreePath: nonEmptyPathSchema,
  branch: branchNameSchema,
  baseRef: z.string().trim().min(1).max(512),
  baseCommit: gitShaSchema,
  attachedAt: isoTimestampSchema,
});
export const TaskFolderRepoMemberSchema = taskFolderRepoMemberSchema;
export type TaskFolderRepoMember = z.infer<typeof taskFolderRepoMemberSchema>;

export const taskFolderManifestSchema = z.strictObject({
  taskId: taskIdSchema,
  workspacePath: nonEmptyPathSchema,
  workspaceIdentity: workspaceIdentitySchema.optional(),
  projectKey: workspaceIdentitySchema,
  rootPath: nonEmptyPathSchema,
  realRootPath: nonEmptyPathSchema,
  anchorPath: nonEmptyPathSchema,
  projectPath: nonEmptyPathSchema,
  projectIsWorktree: z.boolean(),
  branch: branchNameSchema,
  baseBranch: baseBranchSchema.optional(),
  repositories: z.array(taskFolderRepoMemberSchema).max(PROJECT_TRACKED_REPOSITORIES_MAX),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});
export const TaskFolderManifestSchema = taskFolderManifestSchema;
export type TaskFolderManifest = z.infer<typeof taskFolderManifestSchema>;

/** Version 1 stored revision expressions as labels. Only the store may carry these forward unchanged. */
export const storedTaskFolderManifestSchema = taskFolderManifestSchema.extend({
  baseBranch: storedBaseLabelSchema.optional(),
});

export const taskFolderLaunchRequestSchema = z.strictObject({
  taskId: taskIdSchema,
  workspacePath: nonEmptyPathSchema,
  workspaceIdentity: workspaceIdentitySchema.optional(),
  branch: branchNameSchema,
  baseBranch: baseBranchSchema.optional(),
  startFromOrigin: z.boolean().optional(),
  repositories: z.array(nonEmptyPathSchema).max(PROJECT_TRACKED_REPOSITORIES_MAX).optional(),
  trackedFolders: z.array(nonEmptyPathSchema).max(PROJECT_TRACKED_REPOSITORIES_MAX).optional(),
});
export const TaskFolderLaunchRequestSchema = taskFolderLaunchRequestSchema;
export type TaskFolderLaunchRequest = z.infer<typeof taskFolderLaunchRequestSchema>;

export const taskFolderRewoundRepoSchema = z.strictObject({
  name: folderNameSchema,
  repositoryPath: nonEmptyPathSchema,
  worktreePath: nonEmptyPathSchema,
  previousCommit: gitShaSchema,
  targetCommit: gitShaSchema,
});
export type TaskFolderRewoundRepo = z.infer<typeof taskFolderRewoundRepoSchema>;

export const taskFolderSkippedRepoReasonSchema = z.enum(["dirty_worktree", "missing_worktree", "missing_target_ref", "git_error"]);
export type TaskFolderSkippedRepoReason = z.infer<typeof taskFolderSkippedRepoReasonSchema>;

export const taskFolderSkippedRepoSchema = z.strictObject({
  name: folderNameSchema,
  repositoryPath: nonEmptyPathSchema,
  worktreePath: nonEmptyPathSchema,
  reasonCode: taskFolderSkippedRepoReasonSchema,
  reason: z.string().trim().min(1).max(2048),
});
export type TaskFolderSkippedRepo = z.infer<typeof taskFolderSkippedRepoSchema>;

export const taskFolderRewindResultSchema = z.strictObject({
  taskId: taskIdSchema,
  projectKey: workspaceIdentitySchema,
  rewound: z.array(taskFolderRewoundRepoSchema),
  skipped: z.array(taskFolderSkippedRepoSchema),
});
export const TaskFolderRewindResultSchema = taskFolderRewindResultSchema;
export type TaskFolderRewindResult = z.infer<typeof taskFolderRewindResultSchema>;

export const worktreeLayoutCommandSpecSchema = z.strictObject({
  executable: nonEmptyPathSchema,
  args: z.array(z.string().max(MAX_PATH_LENGTH).refine(noNul, "Invalid NUL byte.")).max(128).default([]),
});
export type WorktreeLayoutCommandSpec = z.infer<typeof worktreeLayoutCommandSpecSchema>;

export const worktreeLayoutApprovalGrantSchema = z.strictObject({
  approved: z.literal(true),
  commandHash: z.string().regex(/^[0-9a-f]{64}$/u, "Expected 64-char lowercase SHA-256 hex digest."),
  approvedBy: z.string().trim().min(1).max(256).default("host"),
  approvalId: z.string().trim().min(1).max(256).optional(),
  approvedAt: isoTimestampSchema.optional(),
});
export const WorktreeLayoutApprovalGrantSchema = worktreeLayoutApprovalGrantSchema;
export type WorktreeLayoutApprovalGrant = z.infer<typeof worktreeLayoutApprovalGrantSchema>;

export const worktreeLayoutConfigSchema = z.strictObject({
  create: worktreeLayoutCommandSpecSchema,
  remove: worktreeLayoutCommandSpecSchema.optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
  approval: worktreeLayoutApprovalGrantSchema.optional(),
});
export const WorktreeLayoutConfigSchema = worktreeLayoutConfigSchema;
export type WorktreeLayoutConfig = z.infer<typeof worktreeLayoutConfigSchema>;

export const taskFolderProjectEntrySchema = z.strictObject({
  workspacePath: nonEmptyPathSchema,
  workspaceIdentity: workspaceIdentitySchema.optional(),
  projectKey: workspaceIdentitySchema,
  trackedRepositories: z.array(trackedRepositorySchema).max(PROJECT_TRACKED_REPOSITORIES_MAX),
  exclusions: z.array(nonEmptyPathSchema).max(256),
  taskFolders: z.record(taskIdSchema, storedTaskFolderManifestSchema),
});
export type TaskFolderProjectEntry = z.infer<typeof taskFolderProjectEntrySchema>;

export const taskFoldersStoreFileSchema = z.strictObject({
  version: z.literal(TASK_FOLDERS_STORE_VERSION),
  projects: z.record(workspaceIdentitySchema, taskFolderProjectEntrySchema),
});
export type TaskFoldersStoreFile = z.infer<typeof taskFoldersStoreFileSchema>;

export const EMPTY_TASK_FOLDERS_STORE_FILE: TaskFoldersStoreFile = Object.freeze({
  version: TASK_FOLDERS_STORE_VERSION,
  projects: Object.freeze({}) as TaskFoldersStoreFile["projects"],
});

export interface TaskFolderWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string | null | undefined;
}
export interface AttachRepositoryToTaskFolderRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  repositoryPath: string;
  baseBranch?: string;
  startFromOrigin?: boolean;
}
export interface RestoreMissingTaskFolderWorktreesRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}
export interface RestoreMissingTaskFolderWorktreesResult {
  manifest: TaskFolderManifest;
  restored: string[];
  intact: string[];
}
export interface RewindTaskFolderRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  targetRefs?: Readonly<Record<string, string>>;
}
export interface RunWorktreeLayoutRequest {
  layout: WorktreeLayoutConfig;
  phase?: "create" | "remove";
  manifest: Pick<TaskFolderManifest, "workspacePath" | "rootPath" | "projectPath" | "branch" | "baseBranch" | "repositories">;
  approval?: { approved?: boolean; commandHash?: string; approvedBy?: string; approvalId?: string; approvedAt?: string } | null;
}
export interface RunWorktreeLayoutResult {
  executed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function stripTrailingSlashes(value: string): string {
  let result = value.trim();
  while (result.length > 1 && result.endsWith("/")) result = result.slice(0, -1);
  return result;
}

export function resolveTaskFolderProjectKey(target: TaskFolderWorkspaceTarget): string {
  const identity = target.workspaceIdentity?.trim();
  if (identity) return identity;
  const normalizedPath = stripTrailingSlashes(target.workspacePath);
  if (!normalizedPath) throw new Error("A non-empty workspacePath or workspaceIdentity is required.");
  return normalizedPath;
}

export function resolveTaskFolderRepositoryIdentity(params: {
  projectWorkspacePath: string;
  projectWorkspaceIdentity?: string | null | undefined;
  repositoryPath: string;
}): string {
  const normalizedRepo = stripTrailingSlashes(params.repositoryPath);
  const normalizedProject = stripTrailingSlashes(params.projectWorkspacePath);
  const identity = params.projectWorkspaceIdentity?.trim();
  if (!identity || identity === normalizedProject || stripTrailingSlashes(identity) === normalizedProject) return normalizedRepo;
  return `${identity}::repo:${normalizedRepo}`;
}

export function pickCoordinatedBranchName(desiredBranch: string, repoBranchLists: readonly (readonly string[])[]): string {
  const base = desiredBranch.trim();
  const collides = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (let attempt = 1; attempt <= BRANCH_COLLISION_ATTEMPTS; attempt += 1) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    if (!repoBranchLists.some((list) => list.some((existing) => collides(existing, candidate)))) return candidate;
  }
  throw new Error(`No branch name based on "${base}" is free across all selected repositories.`);
}

export function parseGitmodulesRelativePaths(content: string): string[] {
  return content.split(/\r?\n/u).flatMap((line) => {
    const raw = /^\s*path\s*=\s*(.*?)\s*$/u.exec(line)?.[1];
    const normalized = raw?.replaceAll('"', "").replaceAll("\\", "/").replace(/\/+$/u, "");
    return normalized ? [normalized] : [];
  });
}

export function stripJsoncCommentsAndTrailingCommas(source: string): string {
  const clean = source.startsWith("\uFEFF") ? source.slice(1) : source;
  let stripped = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inStr) {
      stripped += ch;
      esc = !esc && ch === "\\";
      if (!esc && ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      stripped += ch;
    } else if (ch === "/" && clean[i + 1] === "/") {
      i += 2;
      while (i < clean.length && clean[i] !== "\n") i += 1;
      if (i < clean.length) stripped += "\n";
    } else if (ch === "/" && clean[i + 1] === "*") {
      i += 2;
      while (i < clean.length && !(clean[i] === "*" && clean[i + 1] === "/")) {
        if (clean[i] === "\n") stripped += "\n";
        i += 1;
      }
      i += 1;
    } else {
      stripped += ch;
    }
  }
  let out = "";
  inStr = false;
  esc = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (inStr) {
      out += ch;
      esc = !esc && ch === "\\";
      if (!esc && ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === ",") {
      let next = i + 1;
      while (next < stripped.length && /\s/u.test(stripped[next]!)) next += 1;
      if (stripped[next] === "]" || stripped[next] === "}") continue;
    }
    out += ch;
  }
  return out;
}

export function canonicalizeWorktreeLayoutConfig(layout: Pick<WorktreeLayoutConfig, "create" | "remove">): string {
  return JSON.stringify({
    create: { executable: layout.create.executable.trim(), args: [...(layout.create.args ?? [])] },
    remove: layout.remove ? { executable: layout.remove.executable.trim(), args: [...(layout.remove.args ?? [])] } : null,
  });
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (val: number, bits: number) => (val >>> bits) | (val << (32 - bits));

function sha256HexUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const padLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i]! + w[i]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i += 1) state[i] = (state[i]! + next[i]!) >>> 0;
  }
  return Array.from(state, (word) => word.toString(16).padStart(8, "0")).join("");
}

export function computeWorktreeLayoutHash(layout: Pick<WorktreeLayoutConfig, "create" | "remove">): string {
  return sha256HexUtf8(canonicalizeWorktreeLayoutConfig(layout));
}

export function createWorktreeLayoutApproval(
  layout: Pick<WorktreeLayoutConfig, "create" | "remove">,
  metadata?: { approvedBy?: string; approvalId?: string; approvedAt?: string },
): WorktreeLayoutApprovalGrant {
  return worktreeLayoutApprovalGrantSchema.parse({
    approved: true,
    commandHash: computeWorktreeLayoutHash(layout),
    approvedBy: metadata?.approvedBy ?? "host",
    ...(metadata?.approvalId ? { approvalId: metadata.approvalId } : {}),
    ...(metadata?.approvedAt ? { approvedAt: metadata.approvedAt } : {}),
  });
}
