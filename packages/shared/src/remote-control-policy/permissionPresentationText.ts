import type { PermissionMessage, PermissionPresentation } from "./permissionPresentationTypes.js";
import { SECRET_READ_PERMISSION_REASON } from "./permissionSecretRead.js";
import { externalDirectoriesFromReason } from "./permissionExternalDirectory.js";

/**
 * Text built from a permission presentation: titles, one-line summaries, the policy reason line and
 * the asking agent's name. Split from `permissionPresentation.ts`, which re-exports it.
 */

type Format = (descriptor: { id: string }, values?: Record<string, string | number>) => string;

function message(id: string, values?: Record<string, string | number>): PermissionMessage {
  return values ? { id, values } : { id };
}

/** Title text: specific titles are complete messages; generic ones embed the action. */
export function formatPermissionTitle(
  presentation: PermissionPresentation,
  format: Format,
): string {
  if (presentation.title.id === "permission.title.generic") {
    const action = format(presentation.action, presentation.action.values);
    return format(presentation.title, { action: lowerFirst(action) });
  }
  return format(presentation.title, presentation.title.values);
}

function lowerFirst(value: string): string {
  return value.length > 0 ? value.charAt(0).toLowerCase() + value.slice(1) : value;
}

/** One line for notifications and lists: action plus the first subject, e.g. "Run a shell command: ls". */
export function formatPermissionSummary(
  presentation: PermissionPresentation,
  format: Format,
): string {
  const action = format(presentation.action, presentation.action.values);
  // Computer Use actions already name the app; show what is typed or pressed instead.
  const first =
    presentation.category === "computerUse"
      ? presentation.targets.find((candidate) => candidate.kind !== "app")
      : presentation.targets[0];
  return first ? `${action}: ${singleLine(first.value)}` : action;
}

function singleLine(value: string): string {
  const line = value.split(/\r?\n/u)[0] ?? value;
  const trimmed = line.trim();
  return trimmed.length > 120 ? `${trimmed.slice(0, 119)}…` : trimmed;
}

const HIDDEN_POLICY_REASONS = new Set([
  SECRET_READ_PERMISSION_REASON,
  "High risk tools require explicit approval",
  "Critical risk tools require explicit approval",
  "Tool has side effects and requires approval",
]);
const PROJECT_RULE_REASON = /^Tool \S+ requires approval by project permission rules$/u;
const ALWAYS_ASK_REASON = /^Tool \S+ always requires explicit approval$/u;
const USER_INTERACTION_REASON = /^Tool \S+ requires user interaction$/u;
/** Headline of the ask for a changed always-allowed MCP tool (specs/tool-approvals.md). */
export const TOOL_DEFINITION_CHANGED_HEADLINE = "This tool changed since you chose to always allow it.";

/** The reason names what changed in an always-allowed MCP tool; shown with its line breaks. */
export function isToolDefinitionChangeReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && reason.trimStart().startsWith(TOOL_DEFINITION_CHANGED_HEADLINE);
}

/**
 * The permission service attaches a diagnostic policy reason to every ask. Generic risk reasons
 * are replaced by the plain-English risk line; rule-based reasons get their own sentence; any other
 * text (for example a hook's message) is shown as written.
 */
export function classifyPermissionReason(
  reason: string | null | undefined,
): { kind: "hide" } | { kind: "message"; message: PermissionMessage } | { kind: "text"; text: string } {
  const trimmed = reason?.trim();
  if (!trimmed || HIDDEN_POLICY_REASONS.has(trimmed) || USER_INTERACTION_REASON.test(trimmed)) {
    return { kind: "hide" };
  }
  // The folders of the outside-the-project ask are shown as targets instead.
  if (externalDirectoriesFromReason(trimmed)) return { kind: "hide" };
  if (PROJECT_RULE_REASON.test(trimmed)) {
    return { kind: "message", message: message("permission.reason.projectRule") };
  }
  if (ALWAYS_ASK_REASON.test(trimmed)) {
    return { kind: "message", message: message("permission.reason.alwaysAsk") };
  }
  return { kind: "text", text: trimmed };
}

/**
 * Names the external agent that asks instead of Orvlet (specs/external-agents.md): "Allow Orvlet to
 * run a shell command?" becomes "Allow Claude Code to run a shell command?". Other titles are kept.
 */
export function withPermissionActor(title: string, actorName: string | undefined): string {
  const actor = actorName?.trim();
  if (!actor) return title;
  return title.replace(/^Allow Orvlet /u, `Allow ${actor} `);
}
