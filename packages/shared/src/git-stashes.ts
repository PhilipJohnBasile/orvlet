import { z } from "zod";

export const GIT_STASH_MAX_ENTRIES = 200;
export const GIT_STASH_PREVIEW_BYTES = 512 * 1024;
const path = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => value.trim().length > 0 && !value.includes("\0"));
export const gitStashObjectIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const name = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    // eslint-disable-next-line no-control-regex -- Names are literal single-line text.
    (value) => !/[\x00-\x1f\x7f-\x9f]/u.test(value),
    "Use a name without control characters.",
  );
export const gitStashRequestSchema = z.object({ workspacePath: path, workspaceIdentity: z.string().max(4096).optional() }).strict();
export const gitStashIdentitySchema = z
  .object({ repoRoot: path, gitDirectory: path, repositoryId: fingerprint })
  .strict();
export const gitStashEntrySchema = z
  .object({
    index: z.number().int().min(0).max(GIT_STASH_MAX_ENTRIES),
    commitId: gitStashObjectIdSchema,
    message: z.string().max(2048),
  })
  .strict();
export const gitStashRecoverySchema = z
  .object({ commitId: gitStashObjectIdSchema, message: z.string().max(2048) })
  .strict();
export const gitStashResultSchema = gitStashIdentitySchema
  .extend({
    fingerprint,
    entries: z.array(gitStashEntrySchema).max(GIT_STASH_MAX_ENTRIES),
    recoveries: z.array(gitStashRecoverySchema).max(GIT_STASH_MAX_ENTRIES),
    truncated: z.boolean(),
    recoveriesTruncated: z.boolean(),
    conflicts: z.array(path).max(GIT_STASH_MAX_ENTRIES),
    conflictsTruncated: z.boolean(),
  })
  .strict();
const admission = gitStashIdentitySchema.extend({ workspacePath: path, workspaceIdentity: z.string().max(4096).optional(), fingerprint });
const selected = {
  index: z
    .number()
    .int()
    .min(0)
    .max(GIT_STASH_MAX_ENTRIES - 1),
  commitId: gitStashObjectIdSchema,
};
export const gitStashPreviewRequestSchema = admission.extend(selected).strict();
export const gitStashPreviewSchema = z
  .object({
    commitId: gitStashObjectIdSchema,
    sections: z
      .array(
        z
          .object({
            kind: z.enum(["staged", "unstaged", "untracked"]),
            patch: z.string().max(GIT_STASH_PREVIEW_BYTES),
            truncated: z.boolean(),
          })
          .strict(),
      )
      .length(3),
  })
  .strict();
export const gitStashMutationRequestSchema = z.discriminatedUnion("action", [
  admission
    .extend({
      action: z.literal("create"),
      name,
      includeUntracked: z.boolean(),
      confirmed: z.literal(true),
    })
    .strict(),
  admission
    .extend({
      action: z.literal("apply"),
      ...selected,
      restoreIndex: z.boolean(),
      confirmed: z.literal(true),
    })
    .strict(),
  admission
    .extend({
      action: z.literal("pop"),
      ...selected,
      restoreIndex: z.boolean(),
      confirmed: z.literal(true),
    })
    .strict(),
  admission.extend({ action: z.literal("drop"), ...selected, confirmed: z.literal(true) }).strict(),
  admission
    .extend({
      action: z.literal("restore"),
      commitId: gitStashObjectIdSchema,
      name,
      confirmed: z.literal(true),
    })
    .strict(),
]);
export const gitStashMutationResultSchema = z
  .object({
    status: z.enum(["ok", "conflicts", "failed"]),
    message: z.string().max(4096),
  })
  .strict();
export type GitStashRequest = z.infer<typeof gitStashRequestSchema>;
export type GitStashIdentity = z.infer<typeof gitStashIdentitySchema>;
export type GitStashEntry = z.infer<typeof gitStashEntrySchema>;
export type GitStashRecovery = z.infer<typeof gitStashRecoverySchema>;
export type GitStashResult = z.infer<typeof gitStashResultSchema>;
export type GitStashPreviewRequest = z.infer<typeof gitStashPreviewRequestSchema>;
export type GitStashPreview = z.infer<typeof gitStashPreviewSchema>;
export type GitStashMutationRequest = z.infer<typeof gitStashMutationRequestSchema>;
export type GitStashMutationResult = z.infer<typeof gitStashMutationResultSchema>;
