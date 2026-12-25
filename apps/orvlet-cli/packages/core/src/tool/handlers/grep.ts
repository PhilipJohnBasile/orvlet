// ============================================================
// Grep Tool Handler
// ============================================================

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  CoreErrorType,
  GrepInputJsonSchema,
  GrepInputSchema,
  GrepOutputJsonSchema,
  GrepOutputSchema,
  createCoreError,
  isFileSystemPortError,
  type FileSystemSearchTextEntry,
  type FileSystemSearchTextResult,
  type GrepInput,
  type GrepOutput,
  type TraceContext,
} from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { matchDenyReadRules } from "@orvlet/shared/deny-read-rules";
import { resolveApprovalControls } from "../executor/approval-controls.js";
import { resolveToolWorkingDirectory, resolveWorkspacePath } from "../path-policy.js";
import { recordGrepContentReadCredit } from "../edit-qwen-helpers.js";
import type { ToolEntry, ToolHandler } from "../types.js";
import { formatGrepFallback, runGrepFallback } from "./grep-fallback.js";
import { grepInternalReference, resolveGrepFileReference } from "./grep-internal-reference.js";
import {
  GITHUB_REFERENCE_TOOL_TIMEOUT_MS,
  resolveGitHubInternalReferenceTimeoutBudget,
  type InternalReferenceSources,
} from "./read-internal-reference.js";

const MAX_GREP_MODEL_BYTES = 20_000;
const DEFAULT_GREP_TIMEOUT_MS = 30_000;
const GREP_TOOL_DESCRIPTION = `Content search built on ripgrep. Prefer this over \`grep\`/\`rg\` via Bash — results integrate with the permission UI and file links.

- Full regex syntax (e.g. "log.*Error", "function\\s+\\w+"). Ripgrep, not grep — escape literal braces (\`interface\\{\\}\`).
- Filter with \`glob\` (e.g. "**/*.tsx") or \`type\` (e.g. "js", "py", "rust").
- \`output_mode\`: "content" (matching lines), "files_with_matches" (paths only, default), or "count".
- \`multiline: true\` for patterns that span lines.
- \`path\` may also be an internal reference (\`task://…\`, \`knowledge://…\`, \`skill://<name>\`, \`agent://<name>\`, \`issue://<number>\`, \`pr://<number>\`, or \`file://…\`). GitHub references use only the configured repository.`;

const grepHandler = async (
  input: unknown,
  context: Parameters<ToolHandler>[1],
  sources: InternalReferenceSources = {},
): Promise<GrepOutput> => {
  const rawParsed = GrepInputSchema.parse(input) as GrepInput;
  // Internal references (specs/internal-references.md) are read like Read and searched in memory; file:// becomes its path.
  const referenceOutput = await grepInternalReference(rawParsed, context, sources);
  if (referenceOutput) return referenceOutput;
  const referencePath = resolveGrepFileReference(rawParsed.path);
  const parsed: GrepInput =
    referencePath === rawParsed.path ? rawParsed : { ...rawParsed, path: referencePath };
  const fileSystemPort = context.fileSystemPort;

  if (!fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "FileSystemPort is not configured for Grep tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Grep",
        },
        recoverable: false,
      },
    );
  }

  const searchPath = parsed.path
    ? resolveWorkspacePath({
        inputPath: parsed.path,
        operation: "read",
        workingDirectory: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
      })
    : resolveToolWorkingDirectory(undefined, {
        operation: "read",
        workingDirectory: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
      });

  const contextLines = parsed.context ?? parsed["-C"];
  let result: FileSystemSearchTextResult;
  try {
    result = await fileSystemPort.searchText(
      {
        path: searchPath,
        pattern: parsed.pattern,
        glob: parsed.glob,
        outputMode: parsed.output_mode,
        beforeContext: parsed["-B"] ?? contextLines,
        afterContext: parsed["-A"] ?? contextLines,
        context: contextLines,
        showLineNumbers: parsed["-n"],
        onlyMatching: parsed["-o"],
        ignoreCase: parsed["-i"],
        type: parsed.type,
        headLimit: parsed.head_limit,
        offset: parsed.offset,
        multiline: parsed.multiline,
        trace: {
          traceId: context.traceId,
          spanId: context.spanId,
          parentSpanId: context.parentSpanId,
          sessionId: context.sessionId,
          turnId: context.turnId,
        } as unknown as TraceContext,
      },
      { signal: context.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "cancelled") {
      throw createCoreError(CoreErrorType.ToolCancelled, "Grep was cancelled", {
        cause: error,
        context: {
          path: searchPath,
          toolCallId: context.toolCallId,
          toolName: "Grep",
        },
        recoverable: true,
      });
    }
    throw error;
  }

  // A folder search never returns lines, counts or names of files that may contain secrets; a Grep
  // whose path is such a file was approved by the user (specs/tool-approvals.md).
  const withheld = withholdSecretFiles(result, searchPath);
  result = withheld.result;
  // Files a deny-read rule covers are left out of a folder search (specs/command-sandbox.md,
  // "Deny-read rules"); a Grep whose path is one was already refused.
  const controls = await resolveApprovalControls({
    getWorkspaceRoot: () => context.workspaceRoot,
    fileSystemPort,
    executionPort: context.executionPort,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  });
  if (controls.denyRead.paths.length > 0 || controls.denyRead.patterns.length > 0) {
    const denied = (path: string) => matchDenyReadRules(controls.denyRead, resolve(context.workingDirectory, path)) !== undefined;
    result = {
      ...result,
      files: result.files.filter((path) => !denied(path)),
      entries: result.entries.filter((entry) => !denied(entry.path)),
    };
  }
  const filenames = result.files.map((filePath) =>
    toDisplayPath(filePath, context.workingDirectory),
  );
  const showLineNumbers = parsed["-n"] ?? true;

  const output: GrepOutput = {
    mode: result.mode,
    durationMs: result.durationMs,
    numFiles: filenames.length,
    filenames: result.mode === "files_with_matches" ? filenames : [],
    truncated: result.truncated,
    appliedLimit: result.appliedLimit,
    appliedOffset: result.appliedOffset,
    ...(withheld.paths.length > 0
      ? {
          withheldSecretFiles: {
            count: withheld.paths.length,
            example: toDisplayPath(withheld.paths[0]!, context.workingDirectory),
          },
        }
      : {}),
  };

  if (result.mode === "content") {
    output.content = result.entries
      .map((entry) => formatContentEntry(entry, context.workingDirectory, showLineNumbers))
      .join("\n");
    output.numLines = result.entries.length;
    output.numMatches = result.numMatches;
    recordGrepContentReadCredit(context.readFileState, result.entries, context.workingDirectory);
  } else if (result.mode === "count") {
    output.content = result.entries
      .map((entry) => `${toDisplayPath(entry.path, context.workingDirectory)}:${entry.count ?? 0}`)
      .join("\n");
    output.numMatches = result.numMatches;
  } else {
    output.numMatches = result.numMatches;
  }

  // Nothing matched: try broader searches and report them (specs/search-fallback.md).
  if (
    filenames.length === 0 &&
    result.entries.length === 0 &&
    (result.numMatches ?? 0) === 0 &&
    !result.truncated &&
    withheld.paths.length === 0 &&
    // Paging past the last result is not a miss.
    !parsed.offset
  ) {
    const fallback = await runGrepFallback(
      {
        pattern: parsed.pattern,
        searchPath,
        ignoreCase: parsed["-i"] === true,
        glob: parsed.glob,
        type: parsed.type,
        multiline: parsed.multiline,
        toDisplayPath: (path) => toDisplayPath(path, context.workingDirectory),
      },
      context,
      fileSystemPort,
    );
    if (fallback) output.fallback = fallback;
  }

  return output;
};

export const grepToolEntry: ToolEntry = {
  capability: "Search file contents with ripgrep-compatible regular expressions",
  metadata: {
    name: "Grep",
    description: GREP_TOOL_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: DEFAULT_GREP_TIMEOUT_MS,
    maxOutputBytes: MAX_GREP_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    untrustedContent: "file",
    needsApproval: false,
  },
  handler: (input, context) => grepHandler(input, context),
  inputSchema: GrepInputJsonSchema,
  outputSchema: GrepOutputJsonSchema,
  runtimeInputSchema: GrepInputSchema,
  runtimeOutputSchema: GrepOutputSchema,
  formatModelContent: formatGrepModelContent,
  permission: {
    permission: "read",
    reason: "Grep only searches file contents and has no external side effects",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path", "input"],
    alwaysAllowPatternSources: ["path", "input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_GREP_MODEL_BYTES,
    maxModelBytes: MAX_GREP_MODEL_BYTES,
    strategy: "artifact",
    preview: {
      maxBytes: MAX_GREP_MODEL_BYTES,
      direction: "head",
    },
    artifact: {
      enabled: true,
      retention: "session",
    },
  },
  timeout: {
    defaultMs: DEFAULT_GREP_TIMEOUT_MS,
    maxMs: GITHUB_REFERENCE_TOOL_TIMEOUT_MS,
    allowCallOverride: false,
  },
  resolveTimeoutBudgetMs: (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    return resolveGitHubInternalReferenceTimeoutBudget((input as { path?: unknown }).path);
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Grep was cancelled before search results were returned",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function withholdSecretFiles(
  result: FileSystemSearchTextResult,
  searchPath: string,
): { result: FileSystemSearchTextResult; paths: string[] } {
  const approvedTarget = resolve(searchPath);
  const isWithheld = (path: string) => resolve(path) !== approvedTarget && isSecretFilePath(path);
  const paths = [
    ...new Set([...result.files, ...result.entries.map((entry) => entry.path)].filter(isWithheld)),
  ];
  if (paths.length === 0) return { result, paths };
  const keptEntries = result.entries.filter((entry) => !isWithheld(entry.path));
  const removedMatches =
    result.mode === "count"
      ? result.entries
          .filter((entry) => isWithheld(entry.path))
          .reduce((sum, entry) => sum + (entry.count ?? 0), 0)
      : result.mode === "content"
        ? result.entries.filter((entry) => isWithheld(entry.path) && entry.matched !== false).length
        : 0;
  return {
    paths,
    result: {
      ...result,
      files: result.files.filter((path) => !isWithheld(path)),
      entries: keptEntries,
      numMatches: Math.max(0, result.numMatches - removedMatches),
    },
  };
}

function withheldSecretNote(result: GrepOutput): string {
  const withheld = result.withheldSecretFiles;
  if (!withheld) return "";
  return `\n\nLeft out ${withheld.count} ${plural(withheld.count, "file")} that may contain secrets (for example ${withheld.example}). Read one to ask the user.`;
}

function formatGrepModelContent(output: unknown): string {
  return (
    formatGrepResultContent(output as GrepOutput) +
    withheldSecretNote(output as GrepOutput) +
    formatGrepFallback((output as GrepOutput).fallback)
  );
}

function formatGrepResultContent(result: GrepOutput): string {
  const mode = result.mode ?? "files_with_matches";
  const limitInfo = formatLimitInfo(result.appliedLimit, result.appliedOffset);

  if (mode === "content") {
    const content = result.content || "No matches found";
    return limitInfo ? `${content}\n\n[Showing results with pagination = ${limitInfo}]` : content;
  }

  if (mode === "count") {
    const content = result.content || "No matches found";
    const matches = result.numMatches ?? 0;
    const files = result.numFiles ?? 0;
    const summary = `Found ${matches} total ${plural(matches, "occurrence")} across ${files} ${plural(files, "file")}.`;
    return `${content}\n\n${summary}${limitInfo ? ` with pagination = ${limitInfo}` : ""}`;
  }

  const filenames = result.filenames ?? [];
  const fileCount = result.numFiles ?? filenames.length;
  if (fileCount === 0) return "No files found";

  return `Found ${fileCount} ${plural(fileCount, "file")}${limitInfo ? ` ${limitInfo}` : ""}\n${filenames.join("\n")}`;
}

function formatLimitInfo(appliedLimit?: number, appliedOffset?: number): string {
  const parts: string[] = [];
  if (appliedLimit !== undefined) parts.push(`limit: ${appliedLimit}`);
  if (appliedOffset !== undefined) parts.push(`offset: ${appliedOffset}`);
  return parts.join(", ");
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

function formatContentEntry(
  entry: FileSystemSearchTextEntry,
  workingDirectory: string,
  showLineNumbers: boolean,
): string {
  const path = toDisplayPath(entry.path, workingDirectory);
  if (showLineNumbers && entry.lineNumber !== undefined) {
    return `${path}:${entry.lineNumber}:${entry.text ?? ""}`;
  }
  return `${path}:${entry.text ?? ""}`;
}

function toDisplayPath(filePath: string, workingDirectory: string): string {
  const relativePath = relative(workingDirectory, filePath);
  if (relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath)) {
    return relativePath.split(sep).join("/");
  }
  return filePath;
}

/** Grep with the agent profiles this task offers, for `agent://` references (specs/internal-references.md). */
export function createGrepToolEntry(sources: InternalReferenceSources = {}): ToolEntry {
  return { ...grepToolEntry, handler: (input, context) => grepHandler(input, context, sources) };
}
