import { z } from "zod";

export const GIT_REFLOG_MAX_ENTRIES = 200;
export const GIT_REFLOG_MAX_OUTPUT_BYTES = 1024 * 1024;
export const GIT_REFLOG_TIMEOUT_MS = 10_000;
const pathSchema = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => value.trim().length > 0 && !value.includes("\0"));
export const gitReflogCommitIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const repositoryIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const gitReflogRequestSchema = z.object({ workspacePath: pathSchema, workspaceIdentity: z.string().max(4096).optional() }).strict();
export const gitReflogEntrySchema = z
  .object({
    commitId: gitReflogCommitIdSchema,
    selector: z.string().max(2048),
    message: z.string().max(2048),
  })
  .strict();
export const gitReflogResultSchema = z
  .object({
    repoRoot: pathSchema,
    gitDirectory: pathSchema,
    repositoryId: repositoryIdSchema,
    entries: z.array(gitReflogEntrySchema).max(GIT_REFLOG_MAX_ENTRIES),
    truncated: z.boolean(),
  })
  .strict();
export const gitReflogRecoveryRequestSchema = gitReflogRequestSchema
  .extend({
    repoRoot: pathSchema,
    gitDirectory: pathSchema,
    repositoryId: repositoryIdSchema,
    commitId: gitReflogCommitIdSchema,
    branchName: z
      .string()
      .min(1)
      .max(200)
      .refine(
        (name) =>
          name === name.trim() &&
          !name.startsWith("-") &&
          !name.startsWith("refs/") &&
          name !== "HEAD" &&
          // eslint-disable-next-line no-control-regex -- Branch input must reject literal terminal controls.
          !/[\s\x00-\x1f\x7f]/u.test(name),
        {
          message:
            "Use a new branch name without spaces, control characters, a leading dash or refs/ prefix; HEAD is reserved.",
        },
      ),
  })
  .strict();
export const gitReflogRecoveryResultSchema = z
  .object({
    branchName: z.string().min(1).max(200),
    commitId: gitReflogCommitIdSchema,
  })
  .strict();
export type GitReflogRequest = z.infer<typeof gitReflogRequestSchema>;
export type GitReflogEntry = z.infer<typeof gitReflogEntrySchema>;
export type GitReflogResult = z.infer<typeof gitReflogResultSchema>;
export type GitReflogRecoveryRequest = z.infer<typeof gitReflogRecoveryRequestSchema>;
export type GitReflogRecoveryResult = z.infer<typeof gitReflogRecoveryResultSchema>;
