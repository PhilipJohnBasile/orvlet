// Search fallback chain of Grep (specs/search-fallback.md): when a content search finds nothing,
// Grep tries broader searches in order and stops at the first that finds something:
//   1. the same pattern ignoring case (when the pattern has letters and -i was not set);
//   2. file names that contain the pattern's longest word (like Glob);
//   3. the user's knowledge collections (only when KnowledgeSearch is offered in this session).
// Every step that ran is reported in the tool result, so the model and the transcript see what was
// tried. Knowledge passages are untrusted data: only their locations are listed, never their text.

import type { FileSystemPort, GrepFallback, GrepFallbackStep, TraceContext } from "@orvlet/contracts";
import { KNOWLEDGE_SEARCH_TOOL_NAME } from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import type { ToolExecutionContext } from "../types.js";

/** At most this many results are listed per step. */
export const GREP_FALLBACK_MAX_RESULTS = 20;

export interface GrepFallbackRequest {
  pattern: string;
  searchPath: string;
  ignoreCase: boolean;
  glob?: string;
  type?: string;
  multiline?: boolean;
  toDisplayPath: (path: string) => string;
}

/** The longest run of name characters in a pattern, when it is at least three long. */
export function fileNameTokenOf(pattern: string): string | null {
  const unescaped = pattern.replace(/\\[bBdDsSwW]/gu, " ").replace(/\\(.)/gu, "$1");
  const runs = unescaped.match(/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/gu) ?? [];
  const longest = runs.reduce((best, run) => (run.length > best.length ? run : best), "");
  return longest.length >= 3 ? longest : null;
}

/** Words of a pattern for a knowledge search (regular expression syntax removed). */
export function knowledgeQueryOf(pattern: string): string | null {
  const words = pattern
    .replace(/\\[bBdDsSwW]/gu, " ")
    .replace(/[\\^$.|?*+()[\]{}]/gu, " ")
    .split(/\s+/u)
    .filter((word) => /[A-Za-z0-9]/u.test(word));
  const query = words.join(" ").trim();
  return query.replace(/[^A-Za-z0-9]/gu, "").length >= 3 ? query.slice(0, 500) : null;
}

function traceOf(context: ToolExecutionContext): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
  } as unknown as TraceContext;
}

function listed(values: readonly string[]): string[] {
  return values.slice(0, GREP_FALLBACK_MAX_RESULTS);
}

export async function runGrepFallback(
  request: GrepFallbackRequest,
  context: ToolExecutionContext,
  fileSystemPort: FileSystemPort,
): Promise<GrepFallback | undefined> {
  const steps: GrepFallbackStep[] = [];
  const done = () => steps.some((step) => step.found > 0);

  if (!request.ignoreCase && /[A-Za-z]/u.test(request.pattern)) {
    const result = await fileSystemPort.searchText(
      {
        path: request.searchPath,
        pattern: request.pattern,
        glob: request.glob,
        type: request.type,
        multiline: request.multiline,
        outputMode: "files_with_matches",
        ignoreCase: true,
        trace: traceOf(context),
      },
      { signal: context.abortSignal },
    );
    const files = result.files.filter((path) => !isSecretFilePath(path));
    steps.push({
      step: "ignore_case",
      query: request.pattern,
      found: files.length,
      results: listed(files.map(request.toDisplayPath)),
    });
  }

  const token = fileNameTokenOf(request.pattern);
  if (!done() && token) {
    const pattern = `**/*${token}*`;
    const result = await fileSystemPort.searchFiles(
      { path: request.searchPath, pattern, maxResults: GREP_FALLBACK_MAX_RESULTS, trace: traceOf(context) },
      { signal: context.abortSignal },
    );
    const files = result.files.filter((path) => !isSecretFilePath(path));
    steps.push({ step: "file_names", query: pattern, found: files.length, results: listed(files.map(request.toDisplayPath)) });
  }

  const query = knowledgeQueryOf(request.pattern);
  const knowledgeOffered = context.providerVisibleToolNames?.includes(KNOWLEDGE_SEARCH_TOOL_NAME) === true;
  // A project deny rule on KnowledgeSearch (for these words) also stops this step; without the check
  // the step does not run.
  const knowledgeDenied =
    !context.isPeerToolDenied || (await context.isPeerToolDenied(KNOWLEDGE_SEARCH_TOOL_NAME, { query: query ?? "" }));
  if (!done() && query && knowledgeOffered && !knowledgeDenied && context.knowledgeSearchPort) {
    try {
      const response = await context.knowledgeSearchPort.search({
        sessionId: String(context.sessionId),
        query,
        limit: GREP_FALLBACK_MAX_RESULTS,
        abortSignal: context.abortSignal,
      });
      if (response.collections.length > 0) {
        steps.push({
          step: "knowledge",
          query,
          found: response.results.length,
          results: listed(
            response.results.map(
              (result) =>
                `${result.path}${result.page !== undefined ? ` page ${result.page}` : ""}:${result.startLine}-${result.endLine} (${result.collectionName})`,
            ),
          ),
        });
      }
    } catch (error) {
      if (context.abortSignal.aborted) throw error;
      steps.push({
        step: "knowledge",
        query,
        found: 0,
        results: [],
        note: `Knowledge search failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return steps.length > 0 ? { steps } : undefined;
}

const STEP_LABELS: Record<GrepFallbackStep["step"], string> = {
  ignore_case: "Same pattern, ignoring case",
  file_names: "File names",
  knowledge: "Knowledge collections",
};

export function formatGrepFallback(fallback: GrepFallback | undefined): string {
  if (!fallback || fallback.steps.length === 0) return "";
  const lines = ["", "", "The pattern matched nothing, so broader searches were tried:"];
  for (const step of fallback.steps) {
    const label = `${STEP_LABELS[step.step]} (${step.query})`;
    if (step.note) {
      lines.push(`- ${label}: ${step.note}`);
      continue;
    }
    if (step.found === 0) {
      lines.push(`- ${label}: nothing found`);
      continue;
    }
    const more = step.found > step.results.length ? ` (${step.found - step.results.length} more not shown)` : "";
    lines.push(`- ${label}: ${step.found} found${more}`);
    for (const result of step.results) lines.push(`  ${result}`);
  }
  if (fallback.steps.some((step) => step.step === "knowledge" && step.found > 0)) {
    lines.push("Knowledge results are locations only; use KnowledgeSearch to read the passages.");
  }
  return lines.join("\n");
}
