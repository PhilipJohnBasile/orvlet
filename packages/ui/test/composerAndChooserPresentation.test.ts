import assert from "node:assert/strict";
import test from "node:test";
import { formatContextUsageAccessibleLabel } from "../src/chat-input-toolbar/contextUsageLabel.js";
import { formatThoughtLevelTriggerLabel } from "../src/chat-input-toolbar/thoughtLevelOptions.js";
import { resolveWorkspaceMenuListPresentation } from "../src/lib/workspaceMenuPresentation.js";
import { resolveWorkspaceFileSearchTarget } from "../src/settings/workspaceFileSearchTarget.js";
import {
  SIDEBAR_AUTO_EXPAND_HYSTERESIS_PX,
  resolveSidebarAutoCollapseAction,
} from "../src/app-shell/sidebarAutoCollapse.js";
import {
  COMPOSER_COLLAPSE_PRIORITY,
  orderByComposerCollapsePriority,
} from "../src/prompt-editor/composerCollapsePriority.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;

/** Minimal formatMessage over the shipped English catalog (simple `{name}` arguments only). */
const intl = {
  formatMessage: ({ id }: { id: string }, values?: Record<string, unknown>) => {
    const message = messages[id];
    assert.ok(message !== undefined, `missing message ${id}`);
    return message.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name] ?? ""));
  },
} as Parameters<typeof formatThoughtLevelTriggerLabel>[0];

test("thinking trigger names the setting, not just the level", () => {
  assert.equal(formatThoughtLevelTriggerLabel(intl, "On"), "Thinking: On");
  assert.equal(formatThoughtLevelTriggerLabel(intl, "Off"), "Thinking: Off");
  assert.equal(formatThoughtLevelTriggerLabel(intl, "High"), "Thinking: High");
});

test("context meter accessible name carries the percentage and tokens", () => {
  assert.equal(
    formatContextUsageAccessibleLabel({
      intl,
      locale: "en-US",
      percent: 9_200 / 200_000,
      size: 200_000,
      used: 9_200,
    }),
    "Context used: 4.6% (9.2K of 200K tokens)",
  );
  assert.match(
    formatContextUsageAccessibleLabel({ intl, locale: "en-US", percent: 3, size: 10, used: 30 }),
    /^Context used: 100% /,
  );
});

test("permission mode trigger message includes the mode", () => {
  assert.equal(
    intl.formatMessage({ id: "chat.toolbar.mode.currentLabel" }, { mode: "Ask before changes" }),
    "Permission mode: Ask before changes",
  );
});

test("project chooser never says 'no match' for an empty query", () => {
  assert.deepEqual(
    resolveWorkspaceMenuListPresentation({
      availableProjectCount: 0,
      visibleProjectCount: 0,
      searchQuery: "",
    }),
    { showSearch: false, showNoMatches: false, showSeparator: false },
  );
  assert.deepEqual(
    resolveWorkspaceMenuListPresentation({
      availableProjectCount: 0,
      visibleProjectCount: 0,
      searchQuery: "   ",
    }),
    { showSearch: false, showNoMatches: false, showSeparator: false },
  );
  assert.deepEqual(
    resolveWorkspaceMenuListPresentation({
      availableProjectCount: 3,
      visibleProjectCount: 3,
      searchQuery: "",
    }),
    { showSearch: true, showNoMatches: false, showSeparator: true },
  );
  assert.deepEqual(
    resolveWorkspaceMenuListPresentation({
      availableProjectCount: 3,
      visibleProjectCount: 0,
      searchQuery: "zzz",
    }),
    { showSearch: true, showNoMatches: true, showSeparator: true },
  );
});

test("chooser and greeting copy", () => {
  assert.equal(messages["chat.empty.noProject"], "No project");
  assert.equal(messages["chat.empty.selectProject"], undefined);
  assert.equal(messages["chat.error.addModelProvider"], "Add a model provider");
  assert.equal(messages["chat.error.setModels"], undefined);
  for (const [id, text] of Object.entries(messages)) {
    if (id.startsWith("chat.empty.greeting.")) {
      assert.doesNotMatch(text, /leave the rest to me/i, id);
    }
  }
});

test("workspace file search edits only a real project and names it", () => {
  assert.deepEqual(resolveWorkspaceFileSearchTarget({ workspacePath: null }), { kind: "none" });
  assert.deepEqual(resolveWorkspaceFileSearchTarget({ workspacePath: "  " }), { kind: "none" });
  assert.deepEqual(
    resolveWorkspaceFileSearchTarget({
      workspacePath: "/Users/me/.orvlet/workspace/default",
      workspacePurpose: "conversation",
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveWorkspaceFileSearchTarget({
      workspacePath: "/Users/me/src/app",
      workspacePurpose: "project",
    }),
    { kind: "project", name: "app", path: "/Users/me/src/app", isRemote: false },
  );
  assert.deepEqual(
    resolveWorkspaceFileSearchTarget({
      workspacePath: "/srv/app",
      workspaceIdentity: "ssh://host/srv/app",
      workspaceLabel: "App (host)",
    }),
    { kind: "project", name: "App (host)", path: "/srv/app", isRemote: true },
  );
  assert.equal(
    intl.formatMessage({ id: "settings.workspaceFileSearch.editingFor" }, { workspace: "app" }),
    "Editing .orvletignore for app",
  );
});

test("sidebar re-expands only after an automatic collapse", () => {
  const base = {
    sidebarWidthPx: 264,
    collapsedSidebarWidthPx: 4,
    thresholdPx: 360,
  };
  assert.equal(
    resolveSidebarAutoCollapseAction({
      ...base,
      conversationWidthPx: 300,
      isSidebarVisible: true,
      sidebarAutoCollapsed: false,
    }),
    "collapse",
  );
  assert.equal(
    resolveSidebarAutoCollapseAction({
      ...base,
      conversationWidthPx: 500,
      isSidebarVisible: true,
      sidebarAutoCollapsed: false,
    }),
    "none",
  );
  const wideEnough = 360 + SIDEBAR_AUTO_EXPAND_HYSTERESIS_PX + (264 - 4);
  assert.equal(
    resolveSidebarAutoCollapseAction({
      ...base,
      conversationWidthPx: wideEnough,
      isSidebarVisible: false,
      sidebarAutoCollapsed: true,
    }),
    "expand",
  );
  // Still inside the hysteresis band: stay collapsed.
  assert.equal(
    resolveSidebarAutoCollapseAction({
      ...base,
      conversationWidthPx: wideEnough - 1,
      isSidebarVisible: false,
      sidebarAutoCollapsed: true,
    }),
    "none",
  );
  // Collapsed by the user: never re-expanded by resizing.
  assert.equal(
    resolveSidebarAutoCollapseAction({
      ...base,
      conversationWidthPx: 2000,
      isSidebarVisible: false,
      sidebarAutoCollapsed: false,
    }),
    "none",
  );
});

test("composer collapse order: the sandbox chip yields its label before the permission mode", () => {
  const p = COMPOSER_COLLAPSE_PRIORITY;
  assert.ok(p.commandSandboxStatus < p.permissionMode);
  assert.ok(p.permissionMode < p.computerUse);
  assert.ok(p.computerUse < p.planMarker);
  // Secondary labels (tier, profiles, a chosen external agent) give way before the permission mode.
  assert.ok(p.processingTier < p.agentProfile);
  assert.ok(p.agentProfile < p.permissionProfile);
  assert.ok(p.permissionProfile < p.commandSandboxStatus);
  assert.ok(p.commandSandboxStatus < p.externalAgent);
  assert.ok(p.externalAgent < p.permissionMode);
  // DOM order of the leading actions: mode, Computer Use, sandbox chip, plan marker.
  const controls = [
    { id: "mode", priority: String(p.permissionMode) },
    { id: "computer-use", priority: String(p.computerUse) },
    { id: "sandbox", priority: String(p.commandSandboxStatus) },
    { id: "plan", priority: String(p.planMarker) },
  ];
  assert.deepEqual(
    orderByComposerCollapsePriority(controls, (control) => control.priority).map((c) => c.id),
    ["sandbox", "mode", "computer-use", "plan"],
  );

  // Greedy fit as in useComposerToolbarFit: compact in order until the content fits.
  const labelWidth: Record<string, number> = { mode: 110, "computer-use": 90, sandbox: 150, plan: 40 };
  const compactUntilFits = (available: number) => {
    const compact = new Set<string>();
    const width = () =>
      controls.reduce((sum, c) => sum + 28 + (compact.has(c.id) ? 0 : labelWidth[c.id]!), 0);
    for (const control of orderByComposerCollapsePriority(controls, (c) => c.priority)) {
      if (width() <= available) break;
      compact.add(control.id);
    }
    return compact;
  };
  const tight = compactUntilFits(4 * 28 + 110 + 90 + 40);
  assert.ok(tight.has("sandbox"));
  assert.equal(tight.has("mode"), false, "collapsing the chip is enough, so the mode keeps its text");
});

test("composer collapse priority parsing: unknown values collapse last, ties keep DOM order", () => {
  const ordered = orderByComposerCollapsePriority(
    [
      { id: "a", priority: undefined },
      { id: "b", priority: "1" },
      { id: "c", priority: "x" },
      { id: "d", priority: "1" },
      { id: "e", priority: "-1" },
    ],
    (control) => control.priority,
  ).map((control) => control.id);
  assert.deepEqual(ordered, ["e", "b", "d", "a", "c"]);
});

test("composer collapse order: the agent and permission profile labels collapse first", async () => {
  const p = COMPOSER_COLLAPSE_PRIORITY;
  assert.ok(p.agentProfile < p.commandSandboxStatus);
  assert.ok(p.permissionProfile < p.commandSandboxStatus);
  // Both profile triggers must be measured by useComposerToolbarFit; without the attribute their
  // labels never collapsed and "Permissions: Project settings" covered the model picker and the
  // dictation button in a 1,200 px window.
  const { readFile } = await import("node:fs/promises");
  for (const [file, key] of [
    ["V4ComposerAgentProfilePicker.tsx", "agentProfile"],
    ["V4ComposerPermissionProfilePicker.tsx", "permissionProfile"],
  ] as const) {
    const source = await readFile(new URL(`../src/v4/composer/${file}`, import.meta.url), "utf8");
    assert.ok(
      source.includes(`data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.${key}}`),
      `${file} marks its trigger with the ${key} collapse priority`,
    );
  }
});
