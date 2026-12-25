// Editable approval scope (specs/tool-approvals.md, "Editable approval scope"): renderer helpers.
// What a pattern matches is decided by the host's runtime matcher (`permissions/scope/preview`);
// nothing here matches patterns, so the preview can never disagree with the saved rule.
import {
  APPROVAL_SCOPE_CONTENT_KEY,
  APPROVAL_SCOPE_RECENT_CALLS_MAX,
  type OrvletPermissionOption,
} from "@orvlet/shared";
import { getPermissionOptionDisplayKind } from "@/lib/permissionRequest.js";

/** Tools whose "Always allow" rule may be edited; the host still decides per request. */
export const SCOPE_EDITABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Bash",
  "Read",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Grep",
  "Glob",
  "WebFetch",
]);

/** Name of the generic project rule option; the secret-file and network-host options differ. */
const PROJECT_RULE_OPTION_NAME = "always allow in this project";

/** The generic "Always allow in this project" option that stores a project rule, if offered. */
export function findProjectRuleOption(options: readonly OrvletPermissionOption[]): OrvletPermissionOption | undefined {
  return options.find(
    (option) =>
      getPermissionOptionDisplayKind(option.kind) === "allowAlways" &&
      option.name.trim().toLowerCase() === PROJECT_RULE_OPTION_NAME &&
      (option.response?.permissionUpdates?.length ?? 0) > 0,
  );
}

/** The single rule pattern the option would store, used to prefill the editor. */
export function defaultScopePattern(option: OrvletPermissionOption | undefined): string {
  for (const update of option?.response?.permissionUpdates ?? []) {
    if (update.type !== "addRules" || update.behavior !== "allow") continue;
    const content = update.rules.find((rule) => rule.ruleContent)?.ruleContent;
    if (content) return content;
  }
  return "";
}

export function canOfferScopeEditor(request: {
  toolName: string | null;
  options: readonly OrvletPermissionOption[];
  origin?: unknown;
}): boolean {
  return Boolean(
    request.toolName && SCOPE_EDITABLE_TOOL_NAMES.has(request.toolName) && !request.origin && findProjectRuleOption(request.options),
  );
}

interface ToolRowLike {
  kind: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  rowId?: number;
}

/** The task's recent calls of `toolName` (newest first, without the current one). */
export function collectRecentToolInputs(
  rows: readonly ToolRowLike[] | undefined,
  toolName: string,
  excludeToolCallId?: string,
  max = APPROVAL_SCOPE_RECENT_CALLS_MAX,
): unknown[] {
  const inputs: unknown[] = [];
  const seen = new Set<string>();
  for (const row of [...(rows ?? [])].reverse()) {
    if (row.kind !== "toolCall" || row.toolName !== toolName || row.toolCallId === excludeToolCallId) continue;
    if (row.input === undefined) continue;
    const subject = scopeSubjectOf(toolName, row.input);
    if (!subject || seen.has(subject)) continue;
    seen.add(subject);
    inputs.push(row.input);
    if (inputs.length >= max) break;
  }
  return inputs;
}

/** The text a rule is matched against, as shown in the preview. */
export function scopeSubjectOf(toolName: string, input: unknown): string {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const field =
    toolName === "Bash"
      ? "command"
      : toolName === "WebFetch"
        ? "url"
        : toolName === "NotebookEdit"
          ? "notebook_path"
          : toolName === "Grep" || toolName === "Glob"
            ? "path"
            : "file_path";
  const value = record[field];
  return typeof value === "string" ? value : "";
}

/** The answer content that carries an edited rule. */
export function approvalScopeAnswerContent(ruleContent: string): Record<string, unknown> {
  return { [APPROVAL_SCOPE_CONTENT_KEY]: { ruleContent } };
}
