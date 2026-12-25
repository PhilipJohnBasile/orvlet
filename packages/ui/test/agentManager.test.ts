// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentManager.test.ts
// specs/agent-manager.md: grouping, inclusion, ordering, filters, text, approval choices, shortcut.
import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultShortcutBindings, isWindowShortcutCommandId, SHORTCUT_COMMANDS } from "@orvlet/shared";
import {
  PERMISSION_FULL_ACCESS_OPTION_ID,
  type PendingInteraction,
  type PermissionRequestPayload,
  type SessionSummary,
} from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import {
  AGENT_MANAGER_RECENT_MS,
  buildAgentManagerGroups,
  countAgentManagerFilters,
  filterAgentManagerGroups,
  formatAgentManagerDuration,
  formatAgentManagerTokens,
  formatAgentManagerToolName,
  resolveAgentManagerSelection,
  resolveAgentManagerStatus,
  type AgentManagerTaskFacts,
} from "../src/agent-manager/agentManagerModel.js";
import {
  agentManagerAccessibleLabel,
  agentManagerMetaParts,
  agentManagerSummaryText,
} from "../src/agent-manager/agentManagerText.js";
import {
  isPlanApprovalRequest,
  resolveAgentManagerApprovalOptions,
} from "../src/agent-manager/agentManagerCommands.js";
import { selectScheduledAutomations } from "../src/agent-manager/AgentManagerScheduled.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";

const NOW = 1_800_000_000_000;
const messages = enUS as Record<string, string>;
const format = (id: string, values?: Record<string, string | number>) => {
  let message = messages[id] ?? id;
  for (const [key, value] of Object.entries(values ?? {})) message = message.replaceAll(`{${key}}`, String(value));
  return message;
};

function session(overrides: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  return {
    workspaceId: "w",
    title: overrides.sessionId,
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: NOW - 60_000,
    createdAt: NOW - 3_600_000,
    ...overrides,
  };
}

const listed = (): AgentManagerTaskFacts => ({ listed: true, archived: false });

test("status: waiting before running; background work keeps a finished turn running; drafts are skipped", () => {
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", phase: "running", pendingInteraction: { interactionId: "p", kind: "permission" } })), "approval");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", phase: "running", pendingInteraction: { interactionId: "q", kind: "userInput" } })), "question");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", phase: "running" })), "running");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", hasBackgroundWork: true })), "running");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", phase: "error" })), "failed");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", phase: "completedInterrupted" })), "stopped");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a" })), "done");
  assert.equal(resolveAgentManagerStatus(session({ sessionId: "a", phase: "draft" })), null);
});

test("groups by identity and endpoint: the same path on two hosts is never merged", () => {
  const groups = buildAgentManagerGroups({
    now: NOW,
    projects: [
      { workspacePath: "/repo", label: "repo (local)", isNoProject: false },
      { workspacePath: "/repo", workspaceIdentity: "ssh://box/repo", endpointKey: "remote-1", label: "repo (box)", isNoProject: false },
      { workspacePath: "/default", label: "No project", isNoProject: true },
    ],
    indexes: [
      { workspacePath: "/default", sessions: [session({ sessionId: "chat", phase: "running" })] },
      { workspacePath: "/repo", workspaceIdentity: "ssh://box/repo", endpointKey: "remote-1", sessions: [session({ sessionId: "r1", phase: "running" })] },
      { workspacePath: "/repo", sessions: [session({ sessionId: "l1", phase: "running" })] },
    ],
    lookupTask: listed,
  });
  assert.deepEqual(groups.map((group) => [group.label, group.isRemote, group.entries.map((entry) => entry.taskId)]), [
    ["repo (local)", false, ["l1"]],
    ["repo (box)", true, ["r1"]],
    ["No project", false, ["chat"]],
  ]);
  assert.equal(groups[1]?.entries[0]?.remoteSessionId, "remote-1");
  assert.equal(groups[1]?.entries[0]?.workspaceIdentity, "ssh://box/repo");
});

test("inclusion: live unless archived; settled only when listed and recent; ordering by status then activity", () => {
  const facts: Record<string, AgentManagerTaskFacts> = {
    old: { listed: true, archived: false },
    archivedRunning: { listed: false, archived: true },
    unlisted: { listed: false, archived: false },
  };
  const groups = buildAgentManagerGroups({
    now: NOW,
    projects: [{ workspacePath: "/p", label: "p", isNoProject: false }],
    indexes: [
      {
        workspacePath: "/p",
        sessions: [
          session({ sessionId: "done", lastActivityAt: NOW - 1_000 }),
          session({ sessionId: "failed", phase: "error", lastActivityAt: NOW - 5_000 }),
          session({ sessionId: "running", phase: "running", lastActivityAt: NOW - 9_000 }),
          session({ sessionId: "approval", phase: "running", pendingInteraction: { interactionId: "i", kind: "permission" } }),
          session({ sessionId: "old", lastActivityAt: NOW - AGENT_MANAGER_RECENT_MS - 1 }),
          session({ sessionId: "archivedRunning", phase: "running" }),
          session({ sessionId: "unlisted" }),
          session({ sessionId: "newRunning", phase: "running" }),
        ],
      },
    ],
    lookupTask: ({ taskId }) => facts[taskId] ?? (taskId === "newRunning" ? undefined : listed()),
  });
  assert.deepEqual(groups[0]?.entries.map((entry) => entry.taskId), ["approval", "running", "newRunning", "failed", "done"]);
});

test("filters and counts", () => {
  const groups = buildAgentManagerGroups({
    now: NOW,
    projects: [],
    indexes: [
      {
        workspacePath: "/p",
        sessions: [
          session({ sessionId: "a", phase: "running" }),
          session({ sessionId: "b", phase: "running", pendingInteraction: { interactionId: "q", kind: "userInput" } }),
          session({ sessionId: "c", phase: "error" }),
          session({ sessionId: "d", phase: "completedInterrupted" }),
        ],
      },
    ],
    lookupTask: listed,
  });
  assert.equal(groups[0]?.label, "p");
  assert.deepEqual(countAgentManagerFilters(groups), { all: 4, needsYou: 1, running: 1, failed: 1, done: 1 });
  assert.deepEqual(filterAgentManagerGroups(groups, "done")[0]?.entries.map((entry) => entry.taskId), ["d"]);
  assert.deepEqual(filterAgentManagerGroups(groups, "failed").length, 1);
  assert.equal(agentManagerSummaryText(format, countAgentManagerFilters(groups)), "1 running, 1 needs you, 1 failed");
  assert.equal(agentManagerSummaryText(format, { all: 0, needsYou: 0, running: 0, failed: 0, done: 0 }), messages["agentManager.summary.idle"]);
});

test("row text and accessible name carry every fact, status in words", () => {
  const [group] = buildAgentManagerGroups({
    now: NOW,
    projects: [{ workspacePath: "/p", label: "Project P", isNoProject: false, branch: "orvlet/demo" }],
    indexes: [
      {
        workspacePath: "/p",
        sessions: [
          session({
            sessionId: "t",
            title: "Fix the parser",
            phase: "running",
            activity: {
              model: "qwen3-4b",
              turnStartedAt: NOW - 125_000,
              currentTool: "mcp__files__read",
              inputTokens: 12_000,
              outputTokens: 345,
              subagents: [{ childSessionId: "c", subagentType: "Explore", title: "Search", status: "running" }],
              subagentsRunning: 2,
              subagentsEnded: 1,
            },
          }),
        ],
      },
    ],
    lookupTask: () => ({ listed: true, archived: false, changeSummary: { fileCount: 3, added: 1, removed: 1, files: [] }, cronAutomationId: "auto" }),
  });
  const entry = group!.entries[0]!;
  assert.deepEqual(agentManagerMetaParts(format, entry, NOW), [
    "Running for 2m",
    "Using files: read",
    "qwen3-4b",
    "12k tokens",
    "3 changed files",
    "2 subagents running",
    "orvlet/demo",
    "Scheduled",
  ]);
  const label = agentManagerAccessibleLabel(format, entry, "Project P", NOW);
  assert.match(label, /^Fix the parser, Running, Project P, Model qwen3-4b, Running for 2m, Using files: read, 12k input and 345 output tokens, 3 changed files, Branch orvlet\/demo, 2 subagents running, Scheduled$/);
});

test("models read the same for live and finished tasks: provider display name and short model name", () => {
  const [group] = buildAgentManagerGroups({
    now: NOW,
    projects: [{ workspacePath: "/p", label: "P", isNoProject: false }],
    indexes: [
      {
        workspacePath: "/p",
        sessions: [
          session({
            sessionId: "live",
            phase: "running",
            activity: { provider: "fake-local", model: "fake-shell", inputTokens: 0, outputTokens: 0, subagents: [], subagentsRunning: 0, subagentsEnded: 0 },
          }),
          session({ sessionId: "done" }),
          session({ sessionId: "path" }),
        ],
      },
    ],
    lookupTask: ({ taskId }) =>
      taskId === "done"
        ? { listed: true, archived: false, model: "fake-local/fake-shell$default" }
        : taskId === "path"
          ? { listed: true, archived: false, model: "llama//Users/me/models/Qwen3.5-4B.gguf" }
          : { listed: true, archived: false },
    providerName: (providerId) => ({ "fake-local": "Fake", llama: "llama.cpp" })[providerId],
  });
  const byId = new Map(group!.entries.map((entry) => [entry.taskId, entry]));
  assert.equal(agentManagerMetaParts(format, byId.get("live")!, NOW).includes("Fake · fake-shell"), true);
  assert.equal(agentManagerMetaParts(format, byId.get("done")!, NOW).includes("Fake · fake-shell"), true);
  assert.equal(byId.get("done")!.model, "fake-local/fake-shell");
  assert.equal(agentManagerMetaParts(format, byId.get("path")!, NOW).includes("llama.cpp · Qwen3.5-4B"), true);
});

test("formatting helpers and selection", () => {
  assert.equal(formatAgentManagerDuration(45_000), "45s");
  assert.equal(formatAgentManagerDuration(3_600_000 + 5 * 60_000), "1h 5m");
  assert.equal(formatAgentManagerDuration(2 * 86_400_000), "2d");
  assert.equal(formatAgentManagerTokens(950), "950");
  assert.equal(formatAgentManagerTokens(1_250), "1.3k");
  assert.equal(formatAgentManagerTokens(2_500_000), "2.5M");
  assert.equal(formatAgentManagerToolName("Bash"), "Bash");
  assert.equal(resolveAgentManagerSelection(["a", "b", "c"], "b", 0), "b");
  assert.equal(resolveAgentManagerSelection(["a", "c"], "b", 1), "c");
  assert.equal(resolveAgentManagerSelection(["a"], "b", 5), "a");
  assert.equal(resolveAgentManagerSelection([], "b", 0), null);
});

test("approval choices are one-time only: never Full access or always rules", () => {
  const option = (optionId: string, kind: "allowOnce" | "allowAlways" | "deny" | "custom", label = optionId) => ({ optionId, kind, label });
  const request = (options: ReturnType<typeof option>[]) => ({
    kind: "permission" as const,
    interaction: {
      interactionId: "i",
      kind: "permission",
      payload: {
        kind: "permission",
        toolCallId: "t",
        toolName: "Bash",
        summary: "Run",
        detail: { command: "ls" },
        options,
        fullAccessOption: option(PERMISSION_FULL_ACCESS_OPTION_ID, "allowOnce", "Full access"),
      },
    } as unknown as PendingInteraction & { payload: PermissionRequestPayload },
  });
  const both = resolveAgentManagerApprovalOptions("s", request([option("always", "allowAlways"), option("once", "allowOnce"), option("no", "deny")]));
  assert.equal(both.approve?.optionId, "once");
  assert.equal(both.deny?.optionId, "no");
  const none = resolveAgentManagerApprovalOptions("s", request([option("always", "allowAlways")]));
  assert.equal(none.approve, null);
  assert.equal(none.deny, null);
  assert.equal(isPlanApprovalRequest({ kind: "userInput", prompt: "p", freeText: false, toolName: "ExitPlanMode" }), true);
  assert.equal(isPlanApprovalRequest({ kind: "userInput", prompt: "p", freeText: true, toolName: "AskUserQuestion" }), false);
});

test("scheduled automations: enabled and active only, soonest first", () => {
  const automation = (automationId: string, extra: Record<string, unknown>) =>
    ({ automationId, title: automationId, enabled: true, lifecycleStatus: "active", ...extra }) as never;
  const rows = selectScheduledAutomations([
    automation("later", { nextRunAt: 20 }),
    automation("off", { enabled: false, nextRunAt: 1 }),
    automation("done", { lifecycleStatus: "completed", nextRunAt: 1 }),
    automation("none", {}),
    automation("soon", { nextRunAt: 10 }),
  ]);
  assert.deepEqual(rows.map((row: { automationId: string }) => row.automationId), ["soon", "later", "none"]);
});

test("openAgentManager is a conflict-free, labeled window shortcut", () => {
  assert.equal(isWindowShortcutCommandId("openAgentManager"), true);
  assert.deepEqual(getDefaultShortcutBindings("openAgentManager"), ["CmdOrCtrl+Shift+e"]);
  assert.ok(messages["settings.shortcuts.command.openAgentManager"]);
  for (const platformInfo of [
    { platform: "MacIntel", userAgent: "Macintosh" },
    { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" },
  ]) {
    assert.equal(checkShortcutBindingConflict("openAgentManager", "CmdOrCtrl+Shift+e", undefined, { platformInfo }), null);
  }
  const defaults = SHORTCUT_COMMANDS.filter((entry) => (entry.scope ?? "global") === "global").flatMap(
    (entry) => entry.defaultBindings,
  );
  assert.equal(new Set(defaults).size, defaults.length);
});
