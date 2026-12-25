/**
 * Runtime-validated requests and results of the Local Host terminal workbench service
 * (specs/terminal-workbench.md, "Services and ownership"): bookmarks, workflows, clips, `--help`
 * reading and terminal assist.
 */
import { z } from "zod";

export const TERMINAL_BOOKMARK_OUTPUT_MAX_CHARS = 64 * 1024;
export const TERMINAL_BOOKMARK_NOTE_MAX_CHARS = 16 * 1024;
export const TERMINAL_BOOKMARKS_PER_WORKSPACE = 200;
export const TERMINAL_WORKFLOW_MAX_BYTES = 256 * 1024;
export const TERMINAL_WORKFLOWS_PER_SOURCE = 200;
export const TERMINAL_ASSIST_OUTPUT_MAX_CHARS = 12_000;
export const TERMINAL_ASSIST_MAX_SUGGESTIONS = 3;
export const TERMINAL_ASSIST_COMMAND_MAX_CHARS = 2000;
export const TERMINAL_ASSIST_EXPLANATION_MAX_CHARS = 600;
export const TERMINAL_HELP_OUTPUT_MAX_BYTES = 256 * 1024;

const workspaceKeySchema = z.string().trim().min(1).max(4096);
const absolutePathSchema = z
  .string()
  .max(4096)
  .refine(
    (value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\"),
    "must be an absolute path",
  );
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const terminalBookmarkSchema = z.object({
  id: idSchema,
  command: z.string().max(16_384),
  commandVerified: z.boolean().default(false),
  cwd: z.string().max(4096).optional(),
  exitCode: z.number().int().nullable(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
  output: z.string().max(TERMINAL_BOOKMARK_OUTPUT_MAX_CHARS),
  note: z.string().max(TERMINAL_BOOKMARK_NOTE_MAX_CHARS),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type TerminalBookmark = z.infer<typeof terminalBookmarkSchema>;

export const listTerminalBookmarksRequestSchema = z.object({ workspaceKey: workspaceKeySchema });
export const saveTerminalBookmarkRequestSchema = z.object({
  workspaceKey: workspaceKeySchema,
  bookmark: terminalBookmarkSchema.omit({ createdAt: true, updatedAt: true }),
});
export const removeTerminalBookmarkRequestSchema = z.object({ workspaceKey: workspaceKeySchema, id: idSchema });

export const terminalWorkflowSourceSchema = z.enum(["project", "personal"]);
export type TerminalWorkflowSource = z.infer<typeof terminalWorkflowSourceSchema>;
export const terminalWorkflowNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export interface TerminalWorkflowFile {
  source: TerminalWorkflowSource;
  name: string;
  markdown: string;
  updatedAt: number;
}

export const listTerminalWorkflowsRequestSchema = z.object({ workspacePath: absolutePathSchema.optional() });
export const saveTerminalWorkflowRequestSchema = z.object({
  source: terminalWorkflowSourceSchema,
  workspacePath: absolutePathSchema.optional(),
  name: terminalWorkflowNameSchema,
  markdown: z.string().refine((value) => new TextEncoder().encode(value).byteLength <= TERMINAL_WORKFLOW_MAX_BYTES, "is too large"),
});
export const deleteTerminalWorkflowRequestSchema = z.object({
  source: terminalWorkflowSourceSchema,
  workspacePath: absolutePathSchema.optional(),
  name: terminalWorkflowNameSchema,
});

export const clipScopeSchema = z.enum(["global", "project", "terminal", "editor"]);
export const contextualClipSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(64 * 1024),
  scope: clipScopeSchema,
  language: z.string().max(40).optional(),
  trigger: z.string().max(40).optional(),
  executeOnTerminalInsert: z.boolean().optional(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
});
export const saveContextualClipRequestSchema = z.object({
  clip: contextualClipSchema.omit({ createdAt: true, updatedAt: true, id: true }).extend({ id: contextualClipSchema.shape.id.optional() }),
});
export const deleteContextualClipRequestSchema = z.object({ id: contextualClipSchema.shape.id });

export const readCommandHelpRequestSchema = z.object({
  workspacePath: absolutePathSchema,
  program: z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/).refine((value) => !value.startsWith("-") && value !== "." && value !== ".."),
  subcommands: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/)).max(3).default([]),
});
export type ReadCommandHelpResult =
  | { ok: true; command: string; text: string; exitCode: number | null; truncated: boolean }
  | { ok: false; message: string };

export const terminalAssistKindSchema = z.enum(["fix", "next", "command"]);
export type TerminalAssistKind = z.infer<typeof terminalAssistKindSchema>;
export const terminalAssistRequestSchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  kind: terminalAssistKindSchema,
  workspacePath: absolutePathSchema,
  workspaceIdentity: z.string().max(4096).optional(),
  shell: z.string().max(64).optional(),
  cwd: z.string().max(4096).optional(),
  command: z.string().max(16_384).optional(),
  exitCode: z.number().int().nullable().optional(),
  output: z.string().max(1024 * 1024).optional(),
  recentCommands: z.array(z.string().max(4096)).max(20).optional(),
  request: z.string().max(4000).optional(),
});
export type TerminalAssistRequest = z.infer<typeof terminalAssistRequestSchema>;

export interface TerminalAssistSuggestion {
  command: string;
  explanation: string;
}

export type TerminalAssistResult =
  | { ok: true; suggestions: TerminalAssistSuggestion[]; redactions: number; model?: string }
  | { ok: false; message: string; cancelled?: boolean };

/** Validation with a readable message naming the first failing field. */
export function parseTerminalWorkbenchRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new Error(
    `Invalid terminal workbench request${issue?.path.length ? ` (${issue.path.join(".")})` : ""}: ${issue?.message ?? "unexpected value"}`,
  );
}
