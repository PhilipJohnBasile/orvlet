// Scoped rules inherited from other agent tools (specs/config-inheritance.md, "Scoped rules"):
// after a model step's tool calls that read, edit or write files, each rule whose globs match one of
// those files and that is not already in the conversation is attached once as a `scoped_rule`
// reminder. Scoped rules never enter the system prompt or the user-context prefix.

import { isAbsolute, relative, resolve } from "node:path";
import { compileGlob, type InheritedContextBundle } from "@orvlet/shared/config-inheritance";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import type { ToolExecutionResult } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

/** File tools and the input field holding the path they touch. */
const FILE_TOOL_PATH_FIELDS: ReadonlyMap<string, string> = new Map([
  ["Read", "file_path"],
  ["Edit", "file_path"],
  ["Write", "file_path"],
  ["CreateDocument", "file_path"],
  ["EditDocumentElements", "file_path"],
  ["MultiEdit", "file_path"],
  ["NotebookEdit", "notebook_path"],
]);

type ScopedRule = InheritedContextBundle["scopedRules"][number];

export interface TouchedToolCall {
  toolName: string;
  input: unknown;
  success: boolean;
}

/** Absolute paths touched by successful file tool calls, in call order, without duplicates. */
export function collectTouchedFilePaths(
  calls: readonly TouchedToolCall[],
  workingDirectory: string,
): string[] {
  const paths: string[] = [];
  for (const call of calls) {
    if (!call.success) continue;
    const field = FILE_TOOL_PATH_FIELDS.get(call.toolName);
    if (!field || !call.input || typeof call.input !== "object") continue;
    const value = (call.input as Record<string, unknown>)[field];
    if (typeof value !== "string" || !value.trim()) continue;
    const absolute = isAbsolute(value) ? resolve(value) : resolve(workingDirectory, value);
    if (!paths.includes(absolute)) paths.push(absolute);
  }
  return paths;
}

function ruleMarker(rule: Pick<ScopedRule, "id">): string {
  return `Rule id: ${rule.id}`;
}

/** Relative path of `path` inside `base`, or null when it is outside. */
function relativeInside(base: string, path: string): string | null {
  const rel = relative(resolve(base), path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.replace(/\\/gu, "/");
}

export function formatScopedRuleAttachment(rule: ScopedRule, matchedPath: string): string {
  return [
    `A rule inherited from another coding agent applies to ${matchedPath}. Follow it while working on matching files.`,
    `Rule: ${rule.label}`,
    `Source: ${rule.sourcePath}`,
    `Applies to: ${rule.globs.join(", ")}`,
    ruleMarker(rule),
    "",
    rule.text,
  ].join("\n");
}

/**
 * The attachments to add for `touchedPaths`: one per matching rule that is not already present in
 * `existingEntries` (a rule removed by compaction is attached again).
 */
export function selectScopedRuleAttachments(
  bundle: InheritedContextBundle | undefined,
  touchedPaths: readonly string[],
  existingEntries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry[] {
  if (!bundle || bundle.scopedRules.length === 0 || touchedPaths.length === 0) return [];
  const present = existingEntries
    .filter((entry) => "kind" in entry && entry.kind === "attachment" && entry.metadata?.source === "scoped_rule")
    .map((entry) => ("content" in entry ? entry.content : ""));
  const attachments: RuntimeMessageEntry[] = [];
  for (const rule of bundle.scopedRules) {
    const marker = `\n${ruleMarker(rule)}\n`;
    if (present.some((content) => content.includes(marker))) continue;
    const globs = rule.globs.map((pattern) => compileGlob(pattern)).filter((glob) => glob !== null);
    let matched: string | undefined;
    for (const path of touchedPaths) {
      const rel = relativeInside(rule.baseDirectory, path);
      if (rel && globs.some((glob) => glob.matches(rel))) {
        matched = rel;
        break;
      }
    }
    if (!matched) continue;
    const entry = systemReminderAttachmentEntry("scoped_rule", formatScopedRuleAttachment(rule, matched));
    entry.metadata.documentSources = [{ sourcePath: rule.sourcePath, start: 0, length: entry.content.length, loaded: true }];
    attachments.push(entry);
  }
  return attachments;
}

/**
 * Commits the scoped-rule attachments for a model step's tool results. Runs after every tool result
 * of the step is committed, so tool results stay contiguous with the assistant's tool calls.
 * Subagent runtimes never receive inherited config.
 */
export function attachInheritedScopedRules(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  results: readonly ToolExecutionResult[],
  toolCallById: { get(toolCallId: string): { input?: unknown } | undefined },
): void {
  const bundle = runtime.config.inheritedContext;
  if (runtime.config.subagentContext || !bundle || bundle.scopedRules.length === 0) return;
  const touchedPaths = collectTouchedFilePaths(
    results.map((result) => ({
      toolName: result.toolName,
      input: toolCallById.get(result.toolCallId)?.input,
      success: result.success,
    })),
    runtime.config.workingDirectory ?? process.cwd(),
  );
  commitTurnRequestEntries(
    runtime,
    state.turnRequestState,
    selectScopedRuleAttachments(bundle, touchedPaths, runtime.messageHistory.borrowReadOnlyRuntimeEntries()),
  );
}
