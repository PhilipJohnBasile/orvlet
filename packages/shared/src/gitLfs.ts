/**
 * Git LFS tracking, transfer and lock contracts (specs/git-lfs-management.md).
 */
import { z } from "zod";

const workspacePath = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !value.includes("\0"));
const workspaceRequest = { workspacePath, workspaceIdentity: z.string().max(4096).optional() };
const lfsPattern = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.includes("\n") &&
      !value.startsWith("-") &&
      !value.startsWith("/") &&
      !value.split(/[\\/]/u).includes(".."),
    "Use a pattern relative to the repository, like *.psd or assets/**.",
  );
const lfsPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0") && !value.startsWith("-") && !value.split(/[\\/]/u).includes(".."));

export const gitLfsTrackPatternSchema = z
  .object({ pattern: z.string().min(1).max(4096), source: z.string().max(4096) })
  .strict();
export type GitLfsTrackPattern = z.infer<typeof gitLfsTrackPatternSchema>;

export const gitLfsFileSchema = z
  .object({
    path: z.string().min(1).max(16_384),
    oid: z.string().max(128),
    sizeBytes: z.number().int().nonnegative(),
    state: z.enum(["materialized", "pointer"]),
  })
  .strict();
export type GitLfsFile = z.infer<typeof gitLfsFileSchema>;

export const gitLfsOverviewRequestSchema = z.object(workspaceRequest).strict();
export type GitLfsOverviewRequest = z.infer<typeof gitLfsOverviewRequestSchema>;
export const gitLfsOverviewSchema = z
  .object({
    installed: z.boolean(),
    version: z.string().max(512).nullable(),
    patterns: z.array(gitLfsTrackPatternSchema).max(1000),
    files: z.array(gitLfsFileSchema).max(5000),
    truncated: z.boolean(),
  })
  .strict();
export type GitLfsOverview = z.infer<typeof gitLfsOverviewSchema>;

export const gitLfsLockSchema = z
  .object({
    id: z.string().min(1).max(256),
    path: z.string().min(1).max(16_384),
    owner: z.string().max(256),
    lockedAt: z.string().max(64),
  })
  .strict();
export type GitLfsLock = z.infer<typeof gitLfsLockSchema>;
export const gitLfsLocksSchema = z
  .object({ locks: z.array(gitLfsLockSchema).max(5000) })
  .strict();
export type GitLfsLocks = z.infer<typeof gitLfsLocksSchema>;

export const gitLfsActionRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...workspaceRequest, action: z.literal("track"), pattern: lfsPattern }).strict(),
  z.object({ ...workspaceRequest, action: z.literal("untrack"), pattern: lfsPattern }).strict(),
  z
    .object({
      ...workspaceRequest,
      action: z.literal("pull"),
      // `git lfs pull --include` separates patterns with commas, so a path with a comma cannot be named.
      paths: z
        .array(lfsPath.refine((value) => !value.includes(","), "Download files with a comma in their name with Pull all LFS content."))
        .max(500)
        .optional(),
    })
    .strict(),
  z
    .object({
      ...workspaceRequest,
      action: z.literal("push"),
      // A remote name, never an option: no leading "-" (the Host also passes "--" before it).
      remote: z.string().min(1).max(256).regex(/^[A-Za-z0-9._][A-Za-z0-9._-]*$/u, "Enter a remote name such as origin."),
      confirmed: z.literal(true),
    })
    .strict(),
  z.object({ ...workspaceRequest, action: z.literal("lock"), path: lfsPath }).strict(),
  z
    .object({
      ...workspaceRequest,
      action: z.literal("unlock"),
      lockId: z.string().min(1).max(256).regex(/^[A-Za-z0-9._:-]+$/u),
      /** Only with the user's explicit choice: removes someone else's lock. */
      force: z.boolean().optional(),
    })
    .strict(),
]);
export type GitLfsActionRequest = z.infer<typeof gitLfsActionRequestSchema>;
export const gitLfsActionResultSchema = z
  .object({ message: z.string().max(4096), lock: gitLfsLockSchema.nullable() })
  .strict();
export type GitLfsActionResult = z.infer<typeof gitLfsActionResultSchema>;

/** `git lfs track` listing: "    *.bin (.gitattributes)" lines under "Listing tracked patterns". */
export function parseLfsTrackListing(output: string): GitLfsTrackPattern[] {
  const patterns: GitLfsTrackPattern[] = [];
  let inTracked = false;
  for (const line of output.split(/\r?\n/u)) {
    if (line.startsWith("Listing tracked patterns")) {
      inTracked = true;
      continue;
    }
    if (line.startsWith("Listing ")) {
      inTracked = false;
      continue;
    }
    if (!inTracked) continue;
    const match = /^\s+(.+?) \((.+)\)\s*$/u.exec(line);
    if (match) patterns.push({ pattern: match[1]!, source: match[2]! });
  }
  return patterns;
}

/** Checks whether file content is a Git LFS pointer file. */
export function isPointerFile(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed.startsWith("version https://git-lfs.github.com/spec/v1") &&
    /\noid sha256:[a-f0-9]{64}\n/u.test(`${trimmed}\n`) &&
    /\nsize \d+/u.test(trimmed)
  );
}

/** Formats a byte size as B, KB, MB or GB. */
export function formatLfsSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
