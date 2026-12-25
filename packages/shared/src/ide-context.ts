// What an IDE companion shares with Orvlet over the local bridge (specs/ide-companion.md): the
// active file, the primary selection and the open files of one workspace folder, as paths relative
// to that folder. Pure: schemas, limits, the chip's location label and the items a sent message
// carries. Nothing here reads a file.
import { z } from "zod";

export const IDE_CONTEXT_MAX_SELECTION_CHARS = 8_000;
export const IDE_CONTEXT_MAX_OPEN_FILES = 50;
export const IDE_CONTEXT_MAX_DIAGNOSTICS = 20;
export const IDE_CONTEXT_MAX_DIAGNOSTIC_MESSAGE_CHARS = 750;
export const IDE_CONTEXT_MAX_DIAGNOSTIC_TOTAL_CHARS = 6_000;
export const IDE_CONTEXT_MAX_PATH_CHARS = 1_024;
export const IDE_CONTEXT_MAX_APP_CHARS = 60;
export const IDE_CONTEXT_MAX_FOLDER_CHARS = 4_096;
const MAX_LINE = 100_000_000;

// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/**
 * True for a `/`-separated path relative to a workspace folder that cannot leave it by its shape:
 * not absolute, no `\`, no control character, no empty, `.` or `..` segment, not starting with `~`.
 */
export function isIdeRelativePath(value: string): boolean {
  if (value.length === 0 || value.length > IDE_CONTEXT_MAX_PATH_CHARS) return false;
  if (value.startsWith("/") || value.startsWith("~") || value.includes("\\")) return false;
  if (CONTROL_CHARACTER.test(value)) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export const ideRelativePathSchema = z
  .string()
  .max(IDE_CONTEXT_MAX_PATH_CHARS)
  .refine(isIdeRelativePath, "must be a path relative to the workspace folder");

/** The workspace folder: an absolute path, used as the workspace key of a local project. */
export const ideWorkspaceFolderSchema = z
  .string()
  .min(2)
  .max(IDE_CONTEXT_MAX_FOLDER_CHARS)
  .refine(
    (value) => value.startsWith("/") && !CONTROL_CHARACTER.test(value) && value.trim() === value,
    "must be an absolute folder path",
  );

/** A companion instance: random per activation. */
export const ideContextSourceSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u, "must be 8–64 letters, digits, _ or -");
export const ideContextSequenceSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ideContextSelectionSchema = z
  .object({
    path: ideRelativePathSchema,
    startLine: z.number().int().min(1).max(MAX_LINE),
    endLine: z.number().int().min(1).max(MAX_LINE),
    text: z.string().min(1).max(IDE_CONTEXT_MAX_SELECTION_CHARS),
    truncated: z.boolean().optional(),
  })
  .strict()
  .refine((selection) => selection.endLine >= selection.startLine, "endLine must not be before startLine");
export type IdeContextSelection = z.infer<typeof ideContextSelectionSchema>;

export const ideContextDiagnosticSchema = z
  .object({
    severity: z.enum(["error", "warning", "information", "hint"]),
    startLine: z.number().int().min(1).max(MAX_LINE),
    startColumn: z.number().int().min(1).max(MAX_LINE),
    endLine: z.number().int().min(1).max(MAX_LINE),
    endColumn: z.number().int().min(1).max(MAX_LINE),
    message: z.string().trim().min(1).max(IDE_CONTEXT_MAX_DIAGNOSTIC_MESSAGE_CHARS),
    source: z.string().trim().min(1).max(100).optional(),
    code: z.string().trim().min(1).max(100).optional(),
    truncated: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (diagnostic) =>
      diagnostic.endLine > diagnostic.startLine ||
      (diagnostic.endLine === diagnostic.startLine && diagnostic.endColumn >= diagnostic.startColumn),
    "diagnostic end must not be before its start",
  );
export type IdeContextDiagnostic = z.infer<typeof ideContextDiagnosticSchema>;

export const ideContextSchema = z
  .object({
    app: z.string().trim().min(1).max(IDE_CONTEXT_MAX_APP_CHARS),
    activeFile: ideRelativePathSchema.optional(),
    selection: ideContextSelectionSchema.optional(),
    openFiles: z.array(ideRelativePathSchema).max(IDE_CONTEXT_MAX_OPEN_FILES),
    diagnostics: z.array(ideContextDiagnosticSchema).max(IDE_CONTEXT_MAX_DIAGNOSTICS).optional(),
    diagnosticsOmitted: z.number().int().min(1).max(100_000).optional(),
  })
  .strict()
  .refine(
      (context) => !context.selection || context.selection.path === context.activeFile,
      "the selection must be in the active file",
    )
  .superRefine((context, refinement) => {
    if ((context.diagnostics?.length ?? 0) > 0 && !context.activeFile) {
      refinement.addIssue({ code: "custom", message: "diagnostics require an active file" });
    }
    const total = context.diagnostics?.reduce((sum, item) => sum + item.message.length, 0) ?? 0;
    if (total > IDE_CONTEXT_MAX_DIAGNOSTIC_TOTAL_CHARS) {
      refinement.addIssue({ code: "custom", message: "diagnostic text exceeds the context limit" });
    }
  });
export type IdeContext = z.infer<typeof ideContextSchema>;

/** Short app name for labels: "Visual Studio Code" reads as "VS Code". */
export function ideAppLabel(app: string): string {
  const name = app.replace(/\s+/gu, " ").trim();
  if (/^visual studio code/iu.test(name)) return "VS Code";
  return name.slice(0, IDE_CONTEXT_MAX_APP_CHARS) || "the editor";
}

/** `src/app.ts:12–20`, `src/app.ts:12`, `src/app.ts`, or null when nothing is active. */
export function formatIdeContextLocation(context: IdeContext): string | null {
  const selection = context.selection;
  if (selection) {
    return selection.startLine === selection.endLine
      ? `${selection.path}:${selection.startLine}`
      : `${selection.path}:${selection.startLine}–${selection.endLine}`;
  }
  return context.activeFile ?? null;
}

/** One sentence for the "start a task?" sheet. */
export function describeIdeContextForSheet(context: IdeContext): string {
  const parts: string[] = [];
  const selection = context.selection;
  if (selection) {
    const lines = selection.endLine - selection.startLine + 1;
    parts.push(
      `the selection from ${selection.path}, ${
        lines === 1 ? `line ${selection.startLine}` : `lines ${selection.startLine}–${selection.endLine}`
      } (${lines} ${lines === 1 ? "line" : "lines"}${selection.truncated ? ", shortened" : ""})`,
    );
  } else if (context.activeFile) {
    parts.push(`the name of the active file ${context.activeFile}`);
  }
  if (context.diagnostics?.length) {
    const omitted = context.diagnosticsOmitted ?? 0;
    parts.push(
      `${context.diagnostics.length} editor ${context.diagnostics.length === 1 ? "diagnostic" : "diagnostics"}${omitted ? ` (${omitted} omitted)` : ""}`,
    );
  }
  const others = context.openFiles.filter((path) => path !== context.activeFile).length;
  if (others > 0) parts.push(`the names of ${others} open ${others === 1 ? "file" : "files"}`);
  if (parts.length === 0) return `It includes nothing from ${ideAppLabel(context.app)}.`;
  const included =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
  return `It includes ${included} from ${ideAppLabel(context.app)}.`;
}

/** The selection-block items a sent message carries (the composer's `# userselect:` block). */
export function ideContextPromptItems(context: IdeContext): Array<{ path?: string; text: string }> {
  const app = ideAppLabel(context.app);
  const items: Array<{ path?: string; text: string }> = [];
  const selection = context.selection;
  if (selection) {
    const lines =
      selection.startLine === selection.endLine
        ? `${selection.startLine}`
        : `${selection.startLine}-${selection.endLine}`;
    items.push({
      path: `${selection.path}:${lines}`,
      text: selection.truncated ? `${selection.text}\n[truncated]` : selection.text,
    });
  } else if (context.activeFile) {
    items.push({ path: context.activeFile, text: `The file open in ${app} (no selection).` });
  }
  if (context.diagnostics?.length) {
    const details = context.diagnostics.map((item) => {
      const code = item.code ? ` ${item.code}` : "";
      const source = item.source ? ` (${item.source}${code})` : code;
      const clipped = item.truncated ? " [truncated]" : "";
      return `- ${context.activeFile}:${item.startLine}:${item.startColumn}: ${item.severity}${source}: ${item.message}${clipped}`;
    });
    const omitted = context.diagnosticsOmitted ?? 0;
    if (omitted) details.push(`- ${omitted} more diagnostics omitted by the editor limit.`);
    items.push({ text: [`Diagnostics from ${app}:`, ...details].join("\n") });
  }
  const others = context.openFiles.filter((path) => path !== context.activeFile);
  if (others.length > 0) {
    items.push({ text: [`Other files open in ${app}:`, ...others.map((path) => `- ${path}`)].join("\n") });
  }
  return items;
}
