// Next-edit locations across dependent files (specs/next-edit-suggestions.md): the runtime-validated
// request of `ICodeMapService.nextEditLocations`, its answer, and what a save changed. Pure.
import { z } from "zod";
import { diffEditRegion } from "./editorEditSuggestions.js";

export const NEXT_EDIT_MAX_CHANGED_LINES = 2_000;
export const NEXT_EDIT_MAX_REMOVED_NAMES = 50;
export const NEXT_EDIT_DEFAULT_LIMIT = 20;
export const NEXT_EDIT_MAX_LIMIT = 50;
export const NEXT_EDIT_MAX_SYMBOLS = 10;
export const NEXT_EDIT_MAX_PER_FILE = 5;
export const NEXT_EDIT_PREVIEW_MAX_CHARS = 160;
export const NEXT_EDIT_NOT_BUILT = "Build the code map in Settings → Code map to see where else a change is needed.";

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export const codeMapNextEditRequestSchema = z
  .object({
    workspace: z
      .object({
        workspacePath: z.string().min(1).max(4_096),
        workspaceIdentity: z.string().max(4_096).optional(),
        remoteSessionId: z.string().max(256).optional(),
      })
      .strict(),
    path: z.string().trim().min(1).max(4_096),
    changedLines: z.array(z.number().int().min(1).max(10_000_000)).max(NEXT_EDIT_MAX_CHANGED_LINES),
    removedNames: z.array(z.string().min(1).max(200).regex(IDENTIFIER, "Expected an identifier.")).max(NEXT_EDIT_MAX_REMOVED_NAMES),
    limit: z.number().int().min(1).max(NEXT_EDIT_MAX_LIMIT).optional(),
  })
  .strict();
export type CodeMapNextEditRequest = z.infer<typeof codeMapNextEditRequestSchema>;

export interface CodeMapNextEditSymbol {
  name: string;
  kind: string;
  line: number;
}

export interface CodeMapNextEditLocation {
  /** Relative to the project folder, with "/" separators. */
  path: string;
  absolutePath: string;
  line: number;
  /** 1-based column of the name on the line. */
  column: number;
  symbol: string;
  /**
   * The name as written on this line when it is not `symbol`: a local alias
   * (`import { fetchUser as getUser }`) or the name a barrel exports it under. Refreshing a pending
   * location matches this name (specs/next-edit-suggestions.md, "Keeping locations current").
   */
  usageName?: string;
  preview: string;
}

export type CodeMapNextEditResult =
  | { status: "ok"; symbols: CodeMapNextEditSymbol[]; locations: CodeMapNextEditLocation[] }
  | { status: "unavailable"; message: string };

const NAME_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*/gu;

/**
 * What a save changed, for finding dependent edits: the changed lines of the previous version and
 * the identifiers the edit removed (specs/next-edit-suggestions.md, "What changed").
 */
export function changedDefinitionHints(previous: string, next: string): { changedLines: number[]; removedNames: string[] } {
  const before = previous.replace(/\r\n?/gu, "\n");
  const after = next.replace(/\r\n?/gu, "\n");
  if (before === after) return { changedLines: [], removedNames: [] };
  const hunks = diffEditRegion(before, after);
  const changedLines: number[] = [];
  const removedText: string[] = [];
  const addedNames = new Set<string>();
  for (const hunk of hunks) {
    hunk.removed.forEach((line, offset) => {
      if (changedLines.length < NEXT_EDIT_MAX_CHANGED_LINES) changedLines.push(hunk.oldLine + offset + 1);
      removedText.push(line);
    });
    for (const line of hunk.added) for (const match of line.matchAll(NAME_PATTERN)) addedNames.add(match[0]);
  }
  const removedNames: string[] = [];
  const seen = new Set<string>();
  for (const line of removedText) {
    for (const match of line.matchAll(NAME_PATTERN)) {
      const name = match[0];
      if (name.length < 3 || seen.has(name) || addedNames.has(name)) continue;
      seen.add(name);
      removedNames.push(name);
      if (removedNames.length >= NEXT_EDIT_MAX_REMOVED_NAMES) return { changedLines, removedNames };
    }
  }
  return { changedLines, removedNames };
}

/** "fetchUser", "fetchUser and loadUser", "fetchUser, loadUser and 2 more". */
export function describeNextEditSymbols(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
