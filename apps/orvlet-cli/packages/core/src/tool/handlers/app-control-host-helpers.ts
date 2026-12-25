// Host helpers of the app control tools (specs/app-control-tools.md, "Host helpers"): open a path of
// this project in the user's external editor, reveal it in Finder, report Orvlet's storage use, and
// list or prune stale worktree records. The Host checks the path and does the work; the window uses
// the platform service for the editor and Finder. Every result says what really happened.
import {
  AppControlCleanWorktreesInputJsonSchema,
  AppControlCleanWorktreesInputSchema,
  AppControlCreateWorktreeInputJsonSchema,
  AppControlCreateWorktreeInputSchema,
  AppControlListWorktreesInputJsonSchema,
  AppControlListWorktreesInputSchema,
  AppControlWorktreeHandoffInputJsonSchema,
  AppControlWorktreeHandoffInputSchema,
  AppControlWorktreeStatusInputJsonSchema,
  AppControlWorktreeStatusInputSchema,
  AppControlOpenInEditorInputJsonSchema,
  AppControlOpenInEditorInputSchema,
  AppControlInstallMcpPresetInputJsonSchema,
  AppControlInstallMcpPresetInputSchema,
  AppControlRevealPathInputJsonSchema,
  AppControlRevealPathInputSchema,
  AppControlStartReviewGuidesInputJsonSchema,
  AppControlStartReviewGuidesInputSchema,
  AppControlStorageUsageInputJsonSchema,
  AppControlStorageUsageInputSchema,
  type AppControlPortOperation,
  type PermissionRuleValue,
} from "@orvlet/contracts";
import { APP_CONTROL_PERMISSION_RULE_KEY, APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import type { ToolEntry, ToolPermissionRulePolicy } from "../types.js";

const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

/** No mode, allow rule or "always" answer skips the prompt; an `AppControl` deny rule still refuses. */
function alwaysAskTasksRulePolicy(): ToolPermissionRulePolicy {
  return {
    evaluateRules: (behavior, rules: readonly PermissionRuleValue[]) =>
      behavior === "allow" ? false : rules.some((rule) => !rule.ruleContent || rule.ruleContent.trim() === "tasks"),
    suggestedPermissionUpdates: [],
  };
}

/** A `tasks` tool that asks every time, in every mode, and offers no "always" choice. */
export function alwaysAskInTasksGroup(entry: ToolEntry, reason: string): ToolEntry {
  return {
    ...entry,
    permission: {
      ...entry.permission!,
      reason,
      riskLevel: "high",
      alwaysAsk: true,
      askOptions: { allowAlways: false },
      ruleKey: APP_CONTROL_PERMISSION_RULE_KEY,
    },
    resolvePermissionRulePolicy: alwaysAskTasksRulePolicy,
  };
}

export function createAppControlHostHelperEntries(helpers: {
  createEntry: (spec: {
    name: (typeof APP_CONTROL_TOOL_NAMES)[keyof typeof APP_CONTROL_TOOL_NAMES];
    capability: string;
    description: string;
    inputSchema: ToolEntry["inputSchema"];
    runtimeInputSchema: unknown;
    toOperation: (input: Record<string, unknown>) => AppControlPortOperation;
    resolveInput?: ToolEntry["resolveInput"];
    validateInput?: ToolEntry["validateInput"];
  }) => ToolEntry;
  withProject: ToolEntry["resolveInput"];
}): ToolEntry[] {
  const clean = helpers.createEntry({
    name: APP_CONTROL_TOOL_NAMES.cleanWorktrees,
    capability: "List or prune stale Git worktree records of this project",
    description:
      "List the stale Git worktree records of this project (worktrees whose folder is gone), and with dry_run false prune those records. It never deletes a worktree folder or a branch. The user approves every call.",
    inputSchema: AppControlCleanWorktreesInputJsonSchema,
    runtimeInputSchema: AppControlCleanWorktreesInputSchema,
    resolveInput: helpers.withProject,
    toOperation: (input) => ({
      kind: "clean_worktrees",
      dryRun: bool(input.dry_run) ?? true,
      ...(num(input.older_than_days) !== undefined ? { olderThanDays: num(input.older_than_days) } : {}),
    }),
  });
  const createWorktree = helpers.createEntry({
    name: APP_CONTROL_TOOL_NAMES.createWorktree,
    capability: "Create a managed Git worktree of this project for new work",
    description:
      "Create a managed Git worktree of this project on a new branch, for new work that should not touch the project folder (it is a separate checkout under Orvlet's worktrees folder). Available only when the user turned on Settings > Git > Let the agent create and list worktrees, for a trusted local project. The user approves every call. It starts no task and changes no file of the project; the result names the worktree folder and branch.",
    inputSchema: AppControlCreateWorktreeInputJsonSchema,
    runtimeInputSchema: AppControlCreateWorktreeInputSchema,
    resolveInput: helpers.withProject,
    toOperation: (input) => ({
      kind: "create_worktree",
      ...(str(input.name) ? { name: str(input.name) } : {}),
      ...(str(input.base_ref) ? { baseRef: str(input.base_ref) } : {}),
    }),
  });
  const startReviewGuides = helpers.createEntry({
    name: APP_CONTROL_TOOL_NAMES.startReviewGuides,
    capability: "Write AI review guides for several pull requests of this project",
    description:
      "Write review guides for up to 10 pull requests of this project, one after another. Each guide is written by this project's model from the pull request's diff in a temporary checkout that is removed afterwards (the repository's hooks do not run, your checkout is untouched) and stored; the user reads it in Git Graph > Pull requests > Guide. Nothing is posted to GitHub. The user approves every call. The result says, per pull request, whether a guide was written, already current, or failed and why.",
    inputSchema: AppControlStartReviewGuidesInputJsonSchema,
    runtimeInputSchema: AppControlStartReviewGuidesInputSchema,
    resolveInput: helpers.withProject,
    toOperation: (input) => ({
      kind: "start_review_guides",
      pullRequests: Array.isArray(input.pull_requests) ? input.pull_requests.filter((value): value is number => typeof value === "number") : [],
      ...(str(input.instructions) ? { instructions: str(input.instructions) } : {}),
    }),
  });
  return [
    alwaysAskInTasksGroup(startReviewGuides, "Writes review guides for pull requests of this project with its model"),
    helpers.createEntry({
      name: APP_CONTROL_TOOL_NAMES.listWorktrees,
      capability: "List the Git worktrees of this project",
      description:
        "List the Git worktrees of this project: path, branch, whether Orvlet manages it and whether it has uncommitted changes. Read-only. Available only when the user turned on Settings > Git > Let the agent create and list worktrees, for a trusted local project.",
      inputSchema: AppControlListWorktreesInputJsonSchema,
      runtimeInputSchema: AppControlListWorktreesInputSchema,
      resolveInput: helpers.withProject,
      toOperation: () => ({ kind: "list_worktrees" }),
    }),
    helpers.createEntry({
      name: APP_CONTROL_TOOL_NAMES.worktreeStatus,
      capability: "Report which worktree and branch this task runs in",
      description:
        "Report where this task runs: the main checkout or a Git worktree, its folder, branch, the commit and base it started from, whether that base is a remote default branch (start from origin), whether it has uncommitted changes, and which direction a handoff would take. Read-only. Available only when the user turned on Settings > Git > Let the agent create and list worktrees, for a trusted local project.",
      inputSchema: AppControlWorktreeStatusInputJsonSchema,
      runtimeInputSchema: AppControlWorktreeStatusInputSchema,
      resolveInput: helpers.withProject,
      toOperation: () => ({ kind: "worktree_status" }),
    }),
    alwaysAskInTasksGroup(
      helpers.createEntry({
        name: APP_CONTROL_TOOL_NAMES.worktreeHandoff,
        capability: "Move this task's work between the project checkout and a worktree",
        description:
          "Move work between the project checkout and a Git worktree. From a managed worktree it applies the worktree branch to the project checkout (merge, cherry-pick or squash; it stops on conflicts and never resolves them). From the project checkout it creates a new worktree carrying the uncommitted changes, which stay in the checkout. Available only when the user turned on Settings > Git > Let the agent create and list worktrees, for a trusted local project. The user approves every call.",
        inputSchema: AppControlWorktreeHandoffInputJsonSchema,
        runtimeInputSchema: AppControlWorktreeHandoffInputSchema,
        resolveInput: helpers.withProject,
        toOperation: (input) => ({
          kind: "worktree_handoff",
          ...(str(input.direction) ? { direction: str(input.direction) as "auto" | "to_worktree" | "to_checkout" } : {}),
          ...(str(input.mode) ? { mode: str(input.mode) as "merge" | "cherry-pick" | "squash" } : {}),
          ...(str(input.squash_message) ? { squashMessage: str(input.squash_message) } : {}),
          ...(str(input.name) ? { name: str(input.name) } : {}),
        }),
      }),
      "Moves work between the project checkout and a Git worktree",
    ),
    alwaysAskInTasksGroup(createWorktree, "Creates a managed Git worktree of this project"),
    helpers.createEntry({
      name: APP_CONTROL_TOOL_NAMES.openInEditor,
      capability: "Open a file or folder of this project in the user's code editor",
      description:
        "Open a file or folder of this project (default: the project folder) in the user's external code editor, or in the installed editor you name (VS Code, Cursor, Zed…). Local projects only. The user approves it first.",
      inputSchema: AppControlOpenInEditorInputJsonSchema,
      runtimeInputSchema: AppControlOpenInEditorInputSchema,
      resolveInput: helpers.withProject,
      toOperation: (input) => ({
        kind: "open_in_editor",
        ...(str(input.path) ? { path: str(input.path) } : {}),
        ...(str(input.editor) ? { editor: str(input.editor) } : {}),
      }),
    }),
    helpers.createEntry({
      name: APP_CONTROL_TOOL_NAMES.revealPath,
      capability: "Show a file or folder of this project in Finder",
      description:
        "Show a file or folder of this project (default: the project folder) in Finder, with a file selected in its folder. Local projects only. The user approves it first.",
      inputSchema: AppControlRevealPathInputJsonSchema,
      runtimeInputSchema: AppControlRevealPathInputSchema,
      resolveInput: helpers.withProject,
      toOperation: (input) => ({
        kind: "reveal_path",
        ...(str(input.path) ? { path: str(input.path) } : {}),
      }),
    }),
    helpers.createEntry({
      name: APP_CONTROL_TOOL_NAMES.installMcpPreset,
      capability: "Add a saved MCP server preset by name",
      description:
        "Add the user's saved MCP server preset (Settings → MCP → Presets) by name. The user approves this call, then confirms the server in Orvlet's MCP form and enters any secret there; you never see or send a secret. Fails when no saved preset has that name.",
      inputSchema: AppControlInstallMcpPresetInputJsonSchema,
      runtimeInputSchema: AppControlInstallMcpPresetInputSchema,
      toOperation: (input) => ({ kind: "install_mcp_preset", name: str(input.name) ?? "" }),
    }),
    helpers.createEntry({
      name: APP_CONTROL_TOOL_NAMES.storageUsage,
      capability: "Report how much disk space Orvlet's data uses",
      description:
        "Report how much disk space Orvlet's data folders use, by category (sessions, tool outputs, logs, backups, exports, runtimes, …), and the free space of their disks. Read-only; it never asks.",
      inputSchema: AppControlStorageUsageInputJsonSchema,
      runtimeInputSchema: AppControlStorageUsageInputSchema,
      toOperation: () => ({ kind: "storage_usage" }),
    }),
    alwaysAskInTasksGroup(clean, "Lists or prunes stale Git worktree records of this project"),
  ];
}
