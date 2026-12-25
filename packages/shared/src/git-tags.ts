import { z } from "zod";

/** Tag create, delete and push (specs/git-tags.md, ledger row 1641). */
export const GIT_TAG_TIMEOUT_MS = 30_000;
export const GIT_TAG_PUSH_TIMEOUT_MS = 120_000;
export const GIT_TAG_MESSAGE_MAX_LENGTH = 4_096;

const pathSchema = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => value.trim().length > 0 && !value.includes("\0"));

export const gitTagCommitIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u, {
  message: "Choose a commit by its full id.",
});

export const gitTagNameSchema = z
  .string()
  .min(1, { message: "Enter a tag name." })
  .max(200)
  .refine(
    (name) =>
      name === name.trim() &&
      !name.startsWith("-") &&
      !name.startsWith("refs/") &&
      // eslint-disable-next-line no-control-regex -- Tag input must reject literal terminal controls.
      !/[\s\x00-\x1f\x7f]/u.test(name),
    {
      message: "Use a tag name without spaces, control characters, a leading dash or refs/ prefix.",
    },
  );

export const gitTagRemoteNameSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (name) =>
      !name.startsWith("-") &&
      !name.includes(":") &&
      !name.includes("/") &&
      // eslint-disable-next-line no-control-regex -- Remote names must not carry terminal controls.
      !/[\s\x00-\x1f\x7f]/u.test(name),
    { message: "Choose one of the repository's configured remotes." },
  );

export const gitTagWorkspaceRequestSchema = z.object({ workspacePath: pathSchema, workspaceIdentity: z.string().max(4096).optional() }).strict();

export const gitTagCreateRequestSchema = gitTagWorkspaceRequestSchema
  .extend({
    name: gitTagNameSchema,
    commitId: gitTagCommitIdSchema,
    /** A non-empty message makes the tag annotated; without one it is lightweight. */
    message: z
      .string()
      .max(GIT_TAG_MESSAGE_MAX_LENGTH, { message: "The tag message is too long." })
      .refine((value) => !value.includes("\0"))
      .optional(),
  })
  .strict();

export const gitTagNameRequestSchema = gitTagWorkspaceRequestSchema
  .extend({ name: gitTagNameSchema })
  .strict();

export const gitTagPushRequestSchema = gitTagNameRequestSchema
  .extend({ remote: gitTagRemoteNameSchema })
  .strict();

export const gitTagCreateResultSchema = z
  .object({
    name: z.string().min(1).max(200),
    commitId: gitTagCommitIdSchema,
    annotated: z.boolean(),
  })
  .strict();

export const gitTagDeleteResultSchema = z
  .object({ name: z.string().min(1).max(200), commitId: gitTagCommitIdSchema })
  .strict();

export const gitTagPushResultSchema = z
  .object({ name: z.string().min(1).max(200), remote: z.string().min(1).max(200) })
  .strict();

export const gitTagRemotesResultSchema = z
  .object({ remotes: z.array(z.string().min(1).max(200)).max(100) })
  .strict();

export const gitHeadCommitResultSchema = z.object({ commitId: gitTagCommitIdSchema }).strict();

export type GitTagWorkspaceRequest = z.infer<typeof gitTagWorkspaceRequestSchema>;
export type GitTagCreateRequest = z.infer<typeof gitTagCreateRequestSchema>;
export type GitTagNameRequest = z.infer<typeof gitTagNameRequestSchema>;
export type GitTagPushRequest = z.infer<typeof gitTagPushRequestSchema>;
export type GitTagCreateResult = z.infer<typeof gitTagCreateResultSchema>;
export type GitTagDeleteResult = z.infer<typeof gitTagDeleteResultSchema>;
export type GitTagPushResult = z.infer<typeof gitTagPushResultSchema>;
export type GitTagRemotesResult = z.infer<typeof gitTagRemotesResultSchema>;
export type GitHeadCommitResult = z.infer<typeof gitHeadCommitResultSchema>;
