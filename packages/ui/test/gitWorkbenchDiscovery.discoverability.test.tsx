// specs/git-cli-open.md, "Palette and Changes pane": tool-pane requests open the Git workbench on the
// matching view and run nothing; the palette lists the six Git commands; the Review toolbar's
// "History and tools" dispatches the history request. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitWorkbenchDiscovery.discoverability.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "@/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { StoreProvider } from "../src/store/StoreProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { GitPaneReviewToolbar } from "../src/GitPaneReviewToolbar.js";
import { GitWorkbenchHost } from "../src/git-graph/GitWorkbenchHost.js";
import { gitGraphDialogViewOf } from "../src/git-graph/GitGraphDialog.js";
import { GIT_GRAPH_VIEWS } from "../src/git-graph/GitGraphViews.js";
import {
  GIT_WORKBENCH_TOOL_VIEW_KINDS,
  addGitWorkbenchListener,
  requestGitWorkbench,
  type GitWorkbenchRequest,
} from "../src/git-graph/gitWorkbenchRequests.js";
import { GIT_PALETTE_COMMANDS, createQuickPickCommands, type GitPaletteViewKind } from "../src/quickpick/quickPickCommands.js";
import { answerGitOpen } from "../src/mcp-bridge/mcpBridgeGitOpen.js";

const noop = () => {};
const unsubscribe = () => () => {};
const broadcastService = new Proxy({}, { get: () => unsubscribe }) as never;

const labelOf = (view: string) => GIT_GRAPH_VIEWS.find((entry) => entry.id === view)?.label;

test("each tool-pane request maps to the dialog view of the same name", () => {
  assert.deepEqual([...GIT_WORKBENCH_TOOL_VIEW_KINDS], ["stashes", "reflog", "undo", "rebase", "pull-requests", "branch-stacks"]);
  for (const kind of GIT_WORKBENCH_TOOL_VIEW_KINDS) {
    assert.deepEqual(gitGraphDialogViewOf({ kind }), { view: kind });
    assert.ok(labelOf(kind), `${kind} is a view-bar entry`);
  }
  assert.deepEqual(gitGraphDialogViewOf({ kind: "history" }), { view: "graph" });
});

test("each tool-pane request opens the mounted workbench on its pane and runs no Git change", async () => {
  const calls: string[] = [];
  // Every Host read stays pending: the test sees only what opening the dialog asks for.
  const gitService = new Proxy(
    {},
    {
      get: (_target, name) =>
        typeof name === "string"
          ? (..._args: unknown[]) => {
              calls.push(name);
              return new Promise(() => {});
            }
          : undefined,
    },
  );
  const services = { gitService } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <TabStoreProvider>
              <GitWorkbenchHost />
            </TabStoreProvider>
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    for (const kind of GIT_WORKBENCH_TOOL_VIEW_KINDS) {
      let handled = false;
      await act(async () => {
        handled = requestGitWorkbench({ workspacePath: "/repo", view: { kind } });
      });
      assert.equal(handled, true, `${kind} request was handled`);
      const pressed = [
        ...testDom.window.document.body.querySelectorAll('nav[aria-label="Repository history views"] button[aria-pressed="true"]'),
      ].map((button) => button.textContent?.trim());
      assert.deepEqual(pressed, [labelOf(kind)], `${kind} opens its pane`);
    }
    const changes = calls.filter((name) => /^(undo|rebase|apply|drop|pop|push|create|delete|merge|restack|run|start|abort|continue|checkout|reset|stash(?!es$|List))/iu.test(name));
    assert.deepEqual(changes, [], "opening tool panes calls only reads");
  } finally {
    await act(async () => root.unmount());
  }
});

const paletteOptions = (openGitWorkbenchView: ((kind: GitPaletteViewKind) => void) | null) => ({
  allowOpenWorkspace: true,
  isSidebarVisible: true,
  themeTarget: "dark" as const,
  shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
  handlers: {
    createTask: noop, openWorkspace: noop, openSettings: noop, openSkillsSettings: noop, openMcpSettings: noop,
    switchTheme: noop, openFeedback: noop, exportLogs: noop, openProductDocs: noop, toggleSidebar: noop,
    toggleTerminal: noop, togglePreview: noop, openTerminalTab: noop, openBrowserTab: noop, openReviewTab: noop,
    openGitWorkbenchView,
  },
});

test("the palette lists the six Git commands and each opens only its view", async () => {
  const opened: GitPaletteViewKind[] = [];
  const commands = createQuickPickCommands(paletteOptions((kind) => opened.push(kind)));
  const ids = ["git-open-history", "git-open-stashes", "git-open-undo", "git-open-reflog", "git-open-pull-requests", "git-open-branch-stacks"];
  for (const id of ids) assert.ok(commands.some((command) => command.id === id), `${id} is listed`);
  for (const entry of GIT_PALETTE_COMMANDS) await commands.find((command) => command.id === entry.id)!.run();
  assert.deepEqual(opened, ["history", "stashes", "undo", "reflog", "pull-requests", "branch-stacks"]);
  // Without a local repository project the commands are absent.
  assert.equal(createQuickPickCommands(paletteOptions(null)).some((command) => command.id.startsWith("git-open-")), false);
});

test("orvlet git still maps only its five views; a tool-pane name opens history", () => {
  const received: GitWorkbenchRequest[] = [];
  const remove = addGitWorkbenchListener((request) => received.push(request));
  try {
    const projects = [{ workspacePath: "/repo" }] as never;
    const result = answerGitOpen({ workspace: "/repo", cwd: "/repo", view: "undo" }, projects);
    if (result.ok) assert.deepEqual(received.at(-1)?.view, { kind: "history" });
    else assert.equal(result.error.code, "invalid_params", "the bridge schema refuses tool-pane views");
    for (const request of received) assert.ok(!GIT_WORKBENCH_TOOL_VIEW_KINDS.includes(request.view.kind as never));
  } finally {
    remove();
  }
});

test("History and tools dispatches the history request for the pane's repository", async () => {
  const received: GitWorkbenchRequest[] = [];
  const remove = addGitWorkbenchListener((request) => received.push(request));
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const toolbar = (target: { workspacePath: string; workspaceIdentity?: string } | null) => (
    <OrvletIntlProvider>
      <StoreProvider broadcastService={broadcastService}>
        <GitPaneReviewToolbar
          files={[{ path: "/repo/a.ts", displayPath: "a.ts", viewed: false }]}
          viewedCount={0}
          hunkProgress={null}
          onNextUnreviewed={noop}
          anyExpanded={false}
          hideGenerated={false}
          hiddenGeneratedCount={0}
          onExpandAll={noop}
          onCollapseAll={noop}
          onHideGeneratedChange={noop}
          onJumpToFile={noop}
          gitWorkbenchTarget={target}
        />
      </StoreProvider>
    </OrvletIntlProvider>
  );
  try {
    await act(async () => root.render(toolbar(null)));
    assert.ok(container.querySelector('[data-testid="git-review-history-and-tools"]') === null);
    await act(async () => root.render(toolbar({ workspacePath: "/repo", workspaceIdentity: "remote:alpha:/repo" })));
    const button = container.querySelector<HTMLButtonElement>('[data-testid="git-review-history-and-tools"]');
    assert.ok(button);
    assert.match(button.textContent ?? "", /History and tools/u);
    await act(async () => button.click());
    assert.deepEqual(received, [{ workspacePath: "/repo", workspaceIdentity: "remote:alpha:/repo", view: { kind: "history" } }]);
  } finally {
    remove();
    await act(async () => root.unmount());
  }
});
