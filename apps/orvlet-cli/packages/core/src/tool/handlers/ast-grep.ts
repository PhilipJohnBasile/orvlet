// ============================================================
// ast_grep / ast_edit — structural search and rewrite (specs/patch-and-structural-edit-tools.md)
// ============================================================

import {
  AST_EDIT_TOOL_NAME,
  AST_GREP_TOOL_NAME,
  AstEditInputJsonSchema,
  AstEditInputSchema,
  AstEditOutputJsonSchema,
  AstEditOutputSchema,
  AstGrepInputJsonSchema,
  AstGrepInputSchema,
  AstGrepOutputJsonSchema,
  AstGrepOutputSchema,
  type ApplyPatchFileChange,
  type AstEditOutput,
  type AstGrepOutput,
  type StructuralLanguage,
  type StructuralMatch,
  type StructuralSearchPort,
} from "@orvlet/contracts";
import { countPatchLines, createStructuredPatch } from "../diff.js";
import {
  commitPlannedChanges,
  describeChanges,
  findPathOutsideWorkspace,
  readExistingText,
  staleReadMessage,
  type PlannedFileChange,
} from "../multi-file-change.js";
import {
  displayPathOf,
  formatUnifiedDiff,
  listStructuralTargets,
  MAX_FILE_BYTES,
  rewriteMatches,
} from "../structural/structural-files.js";
import { resolveAstEditRulePolicy } from "../structural/rule-policy.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure, ToolRuntimePermissionCapability } from "../types.js";

const DEFAULT_MAX_RESULTS = 50;
const MAX_MATCH_TEXT = 400;
const MAX_EDIT_FILES = 100;
const MAX_EDIT_REPLACEMENTS = 2_000;
const FAILURE = { INVALID: 1, NOT_FOUND: 2, TOO_LARGE: 3, OUTSIDE: 4, STALE: 5, IO: 6 } as const;

const AST_GREP_DESCRIPTION = [
  "Finds code by syntax, not text, with an ast-grep pattern: write the code you are looking for and use",
  "$NAME for any one node and $$$NAME for any number of nodes (e.g. `console.log($MSG)`, `useEffect($$$ARGS)`,",
  "`function $F($$$P) { $$$B }`). Matches ignore formatting and comments. Read-only.",
].join(" ");

const AST_EDIT_DESCRIPTION = [
  "Rewrites every match of an ast-grep pattern (see ast_grep) with `rewrite`, substituting $NAME and $$$NAME.",
  "By default it only returns the diff; call again with apply: true to write the files (all or nothing).",
].join(" ");

function failure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

interface ScannedFile {
  path: string;
  source: string;
  matches: StructuralMatch[];
}

/** Reads and matches the target files; a failure for an invalid pattern or path. */
async function scan(
  port: StructuralSearchPort,
  context: ToolExecutionContext,
  input: { pattern: string; lang: StructuralLanguage; path?: string; glob?: string },
): Promise<{ files: ScannedFile[]; searched: number; truncated: boolean; secretFilesSkipped: number; unreadable: number } | ToolHandlerFailure> {
  const targets = await listStructuralTargets(context, input.lang, input.path, input.glob);
  if ("error" in targets) return failure(FAILURE.NOT_FOUND, targets.error);
  const files: ScannedFile[] = [];
  let unreadable = 0;
  for (const path of targets.files) {
    const read = await readExistingText(context, path).catch(() => null);
    if (!read || read.truncated || read.sizeBytes > MAX_FILE_BYTES) {
      unreadable += 1;
      continue;
    }
    let matches: StructuralMatch[];
    try {
      matches = port.findMatches({ language: input.lang, source: read.content, pattern: input.pattern });
    } catch (error) {
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      return failure(FAILURE.INVALID, `The pattern could not be used for ${input.lang}: ${reason}`);
    }
    if (matches.length > 0) files.push({ path, source: read.content, matches });
  }
  return { files, searched: targets.files.length, truncated: targets.truncated, secretFilesSkipped: targets.secretFilesSkipped, unreadable };
}

function oneLine(text: string): string {
  const flat = text.replace(/\s*\n\s*/gu, " ⏎ ");
  return flat.length > MAX_MATCH_TEXT ? `${flat.slice(0, MAX_MATCH_TEXT)}…` : flat;
}

function createAstGrepHandler(port: StructuralSearchPort): ToolHandler {
  return async (input, context) => {
    const parsed = AstGrepInputSchema.parse(input);
    const scanned = await scan(port, context, parsed);
    if ("result" in scanned) return scanned;
    const limit = parsed.max_results ?? DEFAULT_MAX_RESULTS;
    const matches: AstGrepOutput["matches"] = [];
    let total = 0;
    for (const file of scanned.files) {
      for (const match of file.matches) {
        total += 1;
        if (matches.length >= limit) continue;
        matches.push({
          file: displayPathOf(context, file.path),
          line: match.startLine,
          column: match.startColumn,
          endLine: match.endLine,
          text: oneLine(match.text),
          ...(Object.keys(match.metaVariables).length > 0
            ? { metaVariables: Object.fromEntries(Object.entries(match.metaVariables).map(([name, value]) => [name, oneLine(value)])) }
            : {}),
        });
      }
    }
    const output: AstGrepOutput = {
      matches,
      filesSearched: scanned.searched,
      truncated: scanned.truncated || total > matches.length,
      secretFilesSkipped: scanned.secretFilesSkipped,
      unreadableFiles: scanned.unreadable,
    };
    return output;
  };
}

function formatAstGrepModelContent(output: unknown): string {
  const parsed = AstGrepOutputSchema.safeParse(output);
  if (!parsed.success) return "No matches.";
  const { matches, filesSearched, truncated, secretFilesSkipped } = parsed.data;
  const lines = [
    matches.length === 0
      ? `No matches in ${filesSearched} file(s).`
      : `${matches.length}${truncated ? "+" : ""} match(es) in ${filesSearched} file(s) searched:`,
  ];
  for (const match of matches) {
    lines.push(`${match.file}:${match.line}:${match.column}: ${match.text}`);
    for (const [name, value] of Object.entries(match.metaVariables ?? {})) lines.push(`  $${name} = ${value}`);
  }
  if (truncated) lines.push("More matches exist: narrow path or glob, or raise max_results.");
  if (secretFilesSkipped > 0) lines.push(`Left out ${secretFilesSkipped} file(s) that may contain secrets.`);
  return lines.join("\n");
}

function createAstEditHandler(port: StructuralSearchPort): ToolHandler {
  return async (input, context) => {
    const parsed = AstEditInputSchema.parse(input);
    const scanned = await scan(port, context, parsed);
    if ("result" in scanned) return scanned;
    const changes: PlannedFileChange[] = [];
    const files: (ApplyPatchFileChange & { replacements: number })[] = [];
    let replacements = 0;
    for (const file of scanned.files) {
      const rewritten = rewriteMatches(file.source, file.matches, parsed.rewrite);
      if (rewritten.content === file.source) continue;
      replacements += rewritten.replacements;
      const displayPath = displayPathOf(context, file.path);
      const structuredPatch = createStructuredPatch({ filePath: displayPath, oldContent: file.source, newContent: rewritten.content });
      changes.push({ path: file.path, displayPath, before: file.source, after: rewritten.content });
      files.push({ filePath: displayPath, type: "update", structuredPatch, ...countPatchLines(structuredPatch), replacements: rewritten.replacements });
    }
    if (changes.length > MAX_EDIT_FILES || replacements > MAX_EDIT_REPLACEMENTS) {
      return failure(
        FAILURE.TOO_LARGE,
        `The rewrite would change ${changes.length} files (${replacements} replacements); the limit is ${MAX_EDIT_FILES} files and ${MAX_EDIT_REPLACEMENTS} replacements. Narrow path or glob.`,
      );
    }
    const summary = files.map((file) => `M ${file.filePath} (${file.replacements})`).join("\n");
    const base = { replacements, files: files.map(({ replacements: _count, ...file }) => file), summary, secretFilesSkipped: scanned.secretFilesSkipped };
    if (parsed.apply !== true || changes.length === 0) {
      const output: AstEditOutput = { applied: false, ...base };
      return output;
    }
    const outside = await findPathOutsideWorkspace(context, changes);
    if (outside) return failure(FAILURE.OUTSIDE, outside);
    // Re-read each file: it must be exactly what was matched, and not stale against an earlier Read.
    for (const change of changes) {
      const current = await readExistingText(context, change.path);
      if (!current || current.content !== change.before) {
        return failure(FAILURE.STALE, `${change.displayPath} changed while the rewrite was prepared. Run ast_edit again.`);
      }
      const stale = staleReadMessage(context, change.path, current);
      if (stale) return failure(FAILURE.STALE, `${change.displayPath}: ${stale}`);
      change.read = current;
    }
    const committed = await commitPlannedChanges(context, changes);
    if (!committed.ok) return failure(FAILURE.IO, committed.message);
    const output: AstEditOutput = { applied: true, ...base, checkpointFiles: describeChanges(changes) };
    return output;
  };
}

function formatAstEditModelContent(output: unknown): string {
  const parsed = AstEditOutputSchema.safeParse(output);
  if (!parsed.success) return "No changes.";
  const { applied, replacements, files, secretFilesSkipped } = parsed.data;
  if (files.length === 0) return "No matches: nothing to change.";
  const head = applied
    ? `Rewrote ${replacements} match(es) in ${files.length} file(s). (file state is current in your context — no need to Read it back)`
    : `Preview: ${replacements} match(es) in ${files.length} file(s) would change. Nothing was written; call ast_edit again with apply: true to write these changes.`;
  const lines = [head];
  if (!applied) for (const file of files) lines.push(formatUnifiedDiff(file.filePath, file.structuredPatch));
  else lines.push(parsed.data.summary);
  if (secretFilesSkipped > 0) lines.push(`Left out ${secretFilesSkipped} file(s) that may contain secrets.`);
  return lines.join("\n");
}

/** Preview calls are read-only; only `apply: true` uses the edit permission. */
function resolveAstEditPermission(input: unknown): ToolRuntimePermissionCapability | undefined {
  const apply = typeof input === "object" && input !== null && (input as { apply?: unknown }).apply === true;
  if (apply) return undefined;
  return {
    readOnly: true,
    needsApproval: false,
    sideEffectScope: "none",
    riskLevel: "low",
    allowedInPlanMode: true,
    permission: { permission: "read", needsApproval: false, sideEffectScope: "none", riskLevel: "low" },
  };
}

const shared = {
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
} as const;

export function createStructuralToolEntries(port: StructuralSearchPort): ToolEntry[] {
  const astGrep: ToolEntry = {
    capability: `Structural code search (${port.engine})`,
    metadata: {
      name: AST_GREP_TOOL_NAME,
      description: AST_GREP_DESCRIPTION,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 120_000,
      maxOutputBytes: 100_000,
      sideEffectScope: "none",
      riskLevel: "low",
      untrustedContent: "file",
      needsApproval: false,
      allowedInPlanMode: true,
    },
    handler: createAstGrepHandler(port),
    formatModelContent: formatAstGrepModelContent,
    inputSchema: AstGrepInputJsonSchema,
    outputSchema: AstGrepOutputJsonSchema,
    runtimeInputSchema: AstGrepInputSchema,
    runtimeOutputSchema: AstGrepOutputSchema,
    permission: {
      permission: "read",
      reason: "ast_grep only searches file contents",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["path", "input"],
      alwaysAllowPatternSources: ["path", "input"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 100_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "ast_grep was cancelled" },
    ...shared,
  };
  const astEdit: ToolEntry = {
    capability: `Structural code rewrite (${port.engine})`,
    metadata: {
      name: AST_EDIT_TOOL_NAME,
      description: AST_EDIT_DESCRIPTION,
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: 120_000,
      maxOutputBytes: 2_000_000,
      sideEffectScope: "workspace",
      riskLevel: "medium",
      needsApproval: true,
    },
    handler: createAstEditHandler(port),
    formatModelContent: formatAstEditModelContent,
    inputSchema: AstEditInputJsonSchema,
    outputSchema: AstEditOutputJsonSchema,
    runtimeInputSchema: AstEditInputSchema,
    runtimeOutputSchema: AstEditOutputSchema,
    resolvePermissionCapability: resolveAstEditPermission,
    // Edit rules for files inside a rewritten folder apply too (specs/patch-and-structural-edit-tools.md).
    resolvePermissionRulePolicy: (input, context) => resolveAstEditRulePolicy(input, context?.workingDirectory),
    permission: {
      permission: "edit",
      reason: "ast_edit rewrites files through the file-system adapter",
      riskLevel: "medium",
      sideEffectScope: "workspace",
      needsApproval: true,
      patternSources: ["path"],
      alwaysAllowPatternSources: ["path"],
      denyPriority: "beforeAsk",
      // Project rules written for Edit also cover structural rewrites.
      ruleKey: "Edit",
    },
    resultBudget: { maxInlineBytes: 2_000_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: "ast_edit was cancelled before the files were written" },
    ...shared,
  };
  return [astGrep, astEdit];
}
