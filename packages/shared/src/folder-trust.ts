/**
 * Folder trust (specs/tool-approvals.md, "Folder trust"): the file format shared by the Host (which
 * writes it through the workspace-scoped system service), the agent runtime (which denies workspace
 * hooks in an untrusted folder) and the renderer (which asks the user).
 *
 * Pure: no file system or process access.
 */
import { z } from "zod";

export const FOLDER_TRUST_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const FOLDER_TRUST_FILE_NAME = "folder-trust.json";
export const FOLDER_TRUST_PATH_SEGMENTS = [".orvlet", "cli", FOLDER_TRUST_FILE_NAME] as const;

export const folderTrustDecisionSchema = z.enum(["trusted", "untrusted"]);
export type FolderTrustDecision = z.infer<typeof folderTrustDecisionSchema>;

/** `worktree`: copied from the parent project when Orvlet created the worktree (specs/worktrees.md). */
export const folderTrustSourceSchema = z.enum(["prompt", "settings", "migration", "worktree", "cli"]);
export type FolderTrustSource = z.infer<typeof folderTrustSourceSchema>;

const folderTrustEntrySchema = z.strictObject({
  decision: folderTrustDecisionSchema,
  decidedAt: z.number().int().nonnegative(),
  // A source this version does not know (written by a newer Orvlet) keeps the file readable: the
  // entry is kept on write but never counts as a decision here (`readFolderTrustState`).
  source: z.union([folderTrustSourceSchema, z.string().trim().min(1).max(64)]),
});
export type FolderTrustEntry = z.infer<typeof folderTrustEntrySchema>;

function isKnownFolderTrustSource(source: string): source is FolderTrustSource {
  return folderTrustSourceSchema.safeParse(source).success;
}

const workspaceKeySchema = z.string().trim().min(1).max(4096);

export const folderTrustFileSchema = z.strictObject({
  version: z.literal(FOLDER_TRUST_VERSION),
  migrated: z.boolean().optional(),
  folders: z.record(workspaceKeySchema, folderTrustEntrySchema),
});
export type FolderTrustFile = z.infer<typeof folderTrustFileSchema>;

export const EMPTY_FOLDER_TRUST_FILE: FolderTrustFile = Object.freeze({
  version: FOLDER_TRUST_VERSION,
  folders: Object.freeze({}) as Record<string, FolderTrustEntry>,
}) as FolderTrustFile;

/** `unknown` = never decided (or decided by an entry this version does not know). */
export type FolderTrustState = "trusted" | "untrusted" | "unknown";

export interface FolderTrustTarget {
  workspacePath?: string;
  workspaceIdentity?: string;
}

function stripTrailingSeparators(value: string): string {
  let result = value;
  while (result.length > 1 && /[\\/]$/u.test(result) && !/^[A-Za-z]:[\\/]$/u.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * The folder's workspace key: `workspaceIdentity?.trim() || workspacePath`, without a trailing
 * separator. A remote identity is used as is; a path never stands in for a remote identity.
 */
export function folderTrustKey(target: FolderTrustTarget): string | null {
  const identity = target.workspaceIdentity?.trim();
  if (identity) return identity;
  const path = target.workspacePath?.trim();
  return path ? stripTrailingSeparators(path) : null;
}

export function parseFolderTrustText(
  text: string,
): { ok: true; file: FolderTrustFile } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The folder trust file is not valid JSON." };
  }
  const parsed = folderTrustFileSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: "The folder trust file has an unexpected format." };
  }
  return { ok: true, file: parsed.data };
}

export function serializeFolderTrustFile(file: FolderTrustFile): string {
  return `${JSON.stringify(folderTrustFileSchema.parse(file), null, 2)}\n`;
}

export function readFolderTrustState(file: FolderTrustFile, key: string | null): FolderTrustState {
  if (!key) return "unknown";
  const entry = file.folders[key];
  // An entry with an unknown source is ignored (conservative: the folder is not trusted by it).
  if (!entry || !isKnownFolderTrustSource(entry.source)) return "unknown";
  return entry.decision;
}

/**
 * Whether automation (workspace hooks, environment scripts, project MCP servers, trust-gated project
 * configuration) may run for this folder. Fails closed (specs/project-config-trust.md): only an
 * explicit `trusted` decision counts. A missing or unreadable file, an undecided folder and a file
 * the desktop never migrated (a CLI-only install) trust nothing. `migrated` only records that the
 * desktop already recorded its existing projects; it never opens the gate.
 */
export function isFolderTrustedForAutomation(input: {
  file: FolderTrustFile | null;
  readError?: boolean;
  key: string | null;
}): boolean {
  if (input.readError || !input.file) return false;
  return readFolderTrustState(input.file, input.key) === "trusted";
}

/**
 * Whether language servers may start for a folder (specs/lsp.md, "Folder trust"). They load and
 * run project code, so they need an explicit `trusted` decision and fail closed otherwise: an
 * undecided folder, a host that was never migrated, and a missing or unreadable file all mean off.
 * `keys` are the spellings of the folder (its key and its canonical path); an explicit `untrusted`
 * for any of them wins.
 */
export function isFolderTrustedForLanguageServers(input: {
  file: FolderTrustFile | null;
  readError?: boolean;
  keys: readonly (string | null | undefined)[];
}): boolean {
  if (input.readError || !input.file) return false;
  const states = input.keys.filter((key): key is string => Boolean(key)).map((key) => readFolderTrustState(input.file!, key));
  if (states.includes("untrusted")) return false;
  return states.includes("trusted");
}

export function withFolderTrustDecision(
  file: FolderTrustFile,
  key: string,
  decision: FolderTrustDecision | null,
  source: FolderTrustSource,
  now: number,
): FolderTrustFile {
  const folders = { ...file.folders };
  if (decision === null) delete folders[key];
  else folders[key] = { decision, decidedAt: now, source };
  return { ...file, folders };
}

/** Records existing projects as trusted once and marks the file migrated. Idempotent. */
export function withFolderTrustMigration(
  file: FolderTrustFile,
  existingKeys: readonly string[],
  now: number,
): FolderTrustFile {
  if (file.migrated === true) return file;
  const folders = { ...file.folders };
  for (const key of existingKeys) {
    const trimmed = key.trim();
    if (trimmed && !folders[trimmed]) {
      folders[trimmed] = { decision: "trusted", decidedAt: now, source: "migration" };
    }
  }
  return { ...file, migrated: true, folders };
}

export const folderTrustRequestSchema = z.strictObject({
  workspacePath: z.string().trim().min(1).max(4096).optional(),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
});
export type FolderTrustRequest = z.infer<typeof folderTrustRequestSchema>;

export const folderTrustUpdateSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("decide"),
    workspacePath: z.string().trim().min(1).max(4096).optional(),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    decision: folderTrustDecisionSchema.nullable(),
    source: z.enum(["prompt", "settings"]),
  }),
  z.strictObject({
    action: z.literal("migrate"),
    existingKeys: z.array(workspaceKeySchema).max(500),
  }),
]);
export type FolderTrustUpdate = z.infer<typeof folderTrustUpdateSchema>;

export interface FolderTrustView {
  filePath: string;
  key: string | null;
  state: FolderTrustState;
  migrated: boolean;
  /** Effective gate for hooks and environment scripts. */
  automationAllowed: boolean;
  error?: string;
}
