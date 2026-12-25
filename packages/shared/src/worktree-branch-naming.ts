// Model-selected and custom worktree branch names (specs/worktrees.md, "Worktree branch names",
// row 3041). Pure: the mode shape, the prompt, and the strict check of what a model returns.
// A name that fails the check is dropped, never repaired into another branch.
import { z } from "zod";

export const WORKTREE_BRANCH_NAMING_INSTRUCTIONS_MAX_CHARS = 1_000;
export const WORKTREE_BRANCH_NAME_MAX_CHARS = 80;
/** Semantic prefixes the `semantic` mode offers the model. */
export const SEMANTIC_BRANCH_PREFIXES = ["feat", "fix", "docs", "refactor", "perf", "test", "build", "ci", "chore"] as const;

export type WorktreeBranchNamingMode = "prefix" | "semantic" | "custom";
export interface WorktreeBranchNamingSetting {
  mode: WorktreeBranchNamingMode;
  /** For `custom`: issue IDs, namespaces, casing. Ignored by the other modes. */
  instructions?: string;
}

export const worktreeBranchNamingSettingSchema = z
  .object({
    mode: z.enum(["prefix", "semantic", "custom"]),
    instructions: z.string().trim().max(WORKTREE_BRANCH_NAMING_INSTRUCTIONS_MAX_CHARS).optional().catch(undefined),
  })
  .refine((value) => value.mode !== "custom" || (value.instructions?.length ?? 0) > 0);

/** The prompt that asks the model for exactly one branch name. */
export function buildWorktreeBranchNamePrompt(input: {
  title: string;
  mode: Exclude<WorktreeBranchNamingMode, "prefix">;
  instructions?: string | undefined;
  /** The static prefix the fallback branch would use, for context only. */
  staticPrefix: string;
}): string {
  const rules =
    input.mode === "semantic"
      ? [
          `Start with one semantic prefix and a slash, chosen from: ${SEMANTIC_BRANCH_PREFIXES.map((prefix) => `${prefix}/`).join(", ")}.`,
          "Follow it with a short lowercase kebab-case summary of the task, for example fix/login-redirect-loop.",
        ]
      : [
          "Follow these naming instructions exactly. They decide the prefix, any issue ID or namespace, and the casing:",
          input.instructions?.trim() ?? "",
        ];
  return [
    "Name the Git branch for a new worktree for the task below.",
    "Reply with the branch name only: one line, no quotes, no code fence, no explanation.",
    `Use only letters, digits, '.', '_', '-' and '/', at most ${WORKTREE_BRANCH_NAME_MAX_CHARS} characters.`,
    `The default prefix, used if you cannot name it, is ${input.staticPrefix}`,
    ...rules,
    "",
    "Task:",
    input.title.trim().slice(0, 600) || "(untitled)",
  ].join("\n");
}

/**
 * The branch name in a model reply, or null when the reply is not exactly one acceptable name.
 * Strips one wrapping pair of quotes or backticks; nothing else is repaired.
 */
export function parseGeneratedBranchName(reply: string): string | null {
  const text = reply.trim();
  if (!text || text.includes("\n") || text.includes("\r")) return null;
  const unwrapped = text.replace(/^(["'`])(.+)\1$/u, "$2").trim();
  if (unwrapped.length === 0 || unwrapped.length > WORKTREE_BRANCH_NAME_MAX_CHARS) return null;
  if (!/^[A-Za-z0-9._/-]+$/u.test(unwrapped)) return null;
  if (/^[/.-]/u.test(unwrapped) || unwrapped.endsWith("/") || unwrapped.endsWith(".") || unwrapped.endsWith(".lock")) return null;
  if (unwrapped.includes("..") || unwrapped.includes("//") || unwrapped.includes("/.") || unwrapped.includes("@{")) return null;
  return unwrapped;
}
