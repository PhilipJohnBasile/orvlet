// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionInfoModel.test.ts
// specs/session-info-panel.md: the Session info tab (open, dedupe, task scope) and the context view
// model (category mapping, buffer, free space and omission rules).
import assert from "node:assert/strict";
import test from "node:test";
import {
  getVisibleSidePaneTabs,
  openSessionInfoSidePane,
  sessionInfoSidePaneTabId,
} from "../src/lib/workspaceSidePane.ts";
import { SIDE_PANE_TAB_KINDS } from "../src/lib/sidePaneRegions.ts";
import {
  buildSessionContextView,
  connectorStatusPresentation,
  describeSessionHost,
  sessionContextCategoryOf,
  taskToolCountsByServer,
  visibleRows,
  workspaceFolderName,
  type SessionContextWindow,
} from "../src/session-info/sessionInfoModel.ts";

const base = { workspacePath: "/work/app", workspaceIdentity: "ws-1", rootSessionId: "task-1" };

test("one Session info tab per task, keyed by workspace identity", () => {
  const first = openSessionInfoSidePane(null, base);
  assert.equal(first.tabs.length, 1);
  assert.equal(first.tabs[0]!.type, "session-info");
  assert.equal(first.activeTabId, sessionInfoSidePaneTabId(base));
  const again = openSessionInfoSidePane(first, base);
  assert.equal(again.tabs.length, 1, "opening again focuses the same tab");
  const other = openSessionInfoSidePane(again, { ...base, rootSessionId: "task-2" });
  assert.equal(other.tabs.length, 2);
  assert.notEqual(
    sessionInfoSidePaneTabId(base),
    sessionInfoSidePaneTabId({ ...base, workspaceIdentity: "remote:ssh:box:22:me:/work/app" }),
    "a remote identity with the same path is another tab",
  );
  assert.equal(getVisibleSidePaneTabs(other.tabs, { workspaceKey: "ws-1", ownerTaskId: "task-1" }).length, 1);
  assert.equal(getVisibleSidePaneTabs(other.tabs, { workspaceKey: "ws-2", ownerTaskId: "task-1" }).length, 0);
  assert.ok((SIDE_PANE_TAB_KINDS as readonly string[]).includes("session-info"));
});

test("runtime sources map to the pane's categories", () => {
  assert.equal(sessionContextCategoryOf("messages"), "messages");
  assert.equal(sessionContextCategoryOf("meta_user_context"), "system_prompt");
  assert.equal(sessionContextCategoryOf("tool_prompt"), "system_prompt");
  assert.equal(sessionContextCategoryOf("system_tool_schemas"), "system_tools");
  assert.equal(sessionContextCategoryOf("mcp_tool_schemas"), "mcp_tools");
  assert.equal(sessionContextCategoryOf("instructions"), "memory_files");
  assert.equal(sessionContextCategoryOf("memory"), "memory_files");
  assert.equal(sessionContextCategoryOf("unknown_source"), undefined);
});

function contextWindow(overrides: Partial<SessionContextWindow> = {}): SessionContextWindow {
  return {
    usedTokens: 40_000,
    maxTokens: 200_000,
    autoCompactThresholdTokens: 154_000,
    breakdown: [
      { source: "messages", chars: 6_000 },
      { source: "system_prompt", chars: 2_000 },
      { source: "system_tool_schemas", chars: 1_000 },
      { source: "mcp_tool_schemas", chars: 500 },
      { source: "instructions", chars: 300 },
      { source: "memory", chars: 200 },
    ],
    ...overrides,
  } as SessionContextWindow;
}

test("the measured split adds up to the provider total; buffer and free fill the window", () => {
  const view = buildSessionContextView(contextWindow());
  assert.ok(view);
  assert.equal(view.usedPercent, 0.2);
  const tokens = Object.fromEntries(view.categories.map((category) => [category.id, category.tokens]));
  const measured = ["messages", "system_prompt", "system_tools", "mcp_tools", "skills", "memory_files"]
    .map((id) => tokens[id] ?? 0)
    .reduce((sum, value) => sum + value, 0);
  assert.equal(measured, 40_000);
  assert.equal(tokens.messages, 24_000);
  assert.equal(tokens.memory_files, 2_000, "instructions and memory are one category");
  assert.equal(tokens.skills, undefined, "a category with no characters is omitted");
  assert.equal(tokens.autocompact_buffer, 46_000);
  assert.equal(tokens.free, 114_000);
  const total = view.categories.reduce((sum, category) => sum + category.tokens, 0);
  assert.equal(total, 200_000);
  assert.equal(view.tokensUntilAutoCompact, 114_000);
  assert.equal(view.hasBreakdown, true);
});

test("without a breakdown or threshold nothing is estimated", () => {
  const view = buildSessionContextView(contextWindow({ breakdown: undefined, autoCompactThresholdTokens: null }));
  assert.ok(view);
  assert.equal(view.hasBreakdown, false);
  assert.deepEqual(view.categories.map((category) => category.id), ["free"]);
  assert.equal(view.tokensUntilAutoCompact, null);
  assert.equal(view.autoCompactThresholdTokens, null);
  assert.equal(buildSessionContextView(null), null);
  assert.equal(buildSessionContextView(contextWindow({ maxTokens: 0 })), null);
});

test("past the threshold the buffer shrinks to what is left and free space is zero", () => {
  const view = buildSessionContextView(contextWindow({ usedTokens: 180_000 }));
  assert.ok(view);
  const tokens = Object.fromEntries(view.categories.map((category) => [category.id, category.tokens]));
  assert.equal(tokens.autocompact_buffer, 20_000);
  assert.equal(tokens.free, undefined);
  assert.equal(view.tokensUntilAutoCompact, 0);
});

test("detail lists come straight from the runtime", () => {
  const detail = {
    autoCompactThresholdTokens: 154_000,
    mcpTools: [{ name: "search", serverName: "github", tokens: 800 }],
    deferredTools: [{ name: "list", serverName: "linear", tokens: 300 }],
    memoryFiles: [{ name: "AGENTS.md", path: "/repo/AGENTS.md", tokens: 420 }],
  };
  const view = buildSessionContextView(contextWindow({ detail }));
  assert.deepEqual(view?.mcpTools, detail.mcpTools);
  assert.deepEqual(view?.deferredTools, detail.deferredTools);
  assert.deepEqual(view?.memoryFiles, detail.memoryFiles);
  assert.deepEqual([...taskToolCountsByServer(view)], [["github", 1], ["linear", 1]]);
});

test("on-demand skills (row 2423) come from the runtime detail and default to none", () => {
  const detail = {
    autoCompactThresholdTokens: null,
    mcpTools: [],
    deferredTools: [],
    memoryFiles: [],
    onDemandSkills: [{ name: "beta-skill", path: "/repo/.orvlet/skills/beta-skill/SKILL.md", tokens: 2_000 }],
  };
  assert.deepEqual(buildSessionContextView(contextWindow({ detail }))?.onDemandSkills, detail.onDemandSkills);
  const { onDemandSkills: _omitted, ...older } = detail;
  assert.deepEqual(buildSessionContextView(contextWindow({ detail: older }))?.onDemandSkills, []);
});

test("host, folder, connector and list helpers", () => {
  assert.deepEqual(describeSessionHost({ remoteKind: null, isMac: true }), { label: "This Mac", remote: false });
  assert.deepEqual(describeSessionHost({ remoteKind: null, isMac: false }), { label: "This computer", remote: false });
  assert.deepEqual(describeSessionHost({ remoteKind: "ssh", remoteHostLabel: "build-box", isMac: true }), { label: "build-box", remote: true });
  assert.deepEqual(describeSessionHost({ remoteKind: "docker", isMac: true }), { label: "Docker", remote: true });
  assert.equal(workspaceFolderName("/Users/me/git/Orvlet/"), "Orvlet");
  assert.equal(connectorStatusPresentation("connected", true).tone, "green");
  assert.equal(connectorStatusPresentation("connected", false).label, "Off for this task");
  assert.equal(connectorStatusPresentation("failed", true).tone, "red");
  assert.deepEqual(connectorStatusPresentation("disconnected", true, 2), { tone: "green", label: "Connected for this task", spinning: false });
  assert.equal(connectorStatusPresentation("disconnected", false, 2).label, "Off for this task");
  assert.equal(connectorStatusPresentation("connecting", true).spinning, true);
  const items = [1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(visibleRows(items, false), { rows: [1, 2, 3, 4, 5], hidden: 2 });
  assert.deepEqual(visibleRows(items, true), { rows: items, hidden: 0 });
});
