// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionInfoSidePane.test.tsx
// specs/session-info-panel.md: the pane renders the runtime's context accounting, its sections are
// keyboard-operable disclosures, Compact now and Stop send the existing commands, and lists show
// "Show more" past five rows.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { CommandEnvelope, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { V4ConversationContext } from "../src/v4/V4ConversationContext.js";
import { SessionInfoPaneContents } from "../src/session-info/SessionInfoSidePane.js";
import type { SessionInfoSidePaneTab } from "../src/lib/workspaceSidePane.js";

const tab: SessionInfoSidePaneTab = {
  id: "session-info:ws:task-1",
  type: "session-info",
  ownerTaskId: "task-1",
  workspaceKey: "/Users/me/git/app",
  workspacePath: "/Users/me/git/app",
  rootSessionId: "task-1",
};

function snapshot(overrides: Record<string, unknown> = {}): ConversationSnapshot {
  const started = Date.now() - 65_000;
  return {
    sessionId: "task-1",
    pendingInteractions: [],
    meta: { title: "Build" },
    control: { phase: "idle", canStop: false, activeWorks: [] },
    availability: { compact: { allowed: true } },
    inputRouting: { mode: "startNow" },
    config: { model: "local/model", disabledMcpServers: ["notion"] },
    rows: { window: [], totalCount: 0, firstRowId: 0 },
    usage: {
      contextWindow: {
        usedTokens: 50_000,
        maxTokens: 200_000,
        autoCompactThresholdTokens: 154_000,
        breakdown: [
          { source: "messages", chars: 8_000 },
          { source: "system_prompt", chars: 1_000 },
          { source: "mcp_tool_schemas", chars: 1_000 },
        ],
        detail: {
          autoCompactThresholdTokens: 154_000,
          mcpTools: [{ name: "search_issues", serverName: "github", tokens: 812 }],
          deferredTools: [{ name: "list_issues", serverName: "linear", tokens: 300 }],
          memoryFiles: [{ name: "AGENTS.md", path: "/Users/me/git/app/AGENTS.md", tokens: 420 }],
        },
      },
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    backgroundWorks: Array.from({ length: 7 }, (_, index) => ({
      workId: `work-${index}`,
      kind: "bash",
      title: `npm run job-${index}`,
      status: "running",
      startedAt: started,
      cancellable: true,
    })),
    ...overrides,
  } as unknown as ConversationSnapshot;
}

function inertService(): unknown {
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === "then") return undefined;
        if (typeof property === "string" && property.startsWith("on")) return () => Object.assign(() => undefined, { dispose() {} });
        return async () => null;
      },
    },
  );
}

async function mount(t: TestContext, value: ConversationSnapshot) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const sent: CommandEnvelope[] = [];
  const state = { snapshot: value };
  const store = { getState: () => state, subscribe: () => () => undefined };
  const conversation = {
    layer: { acquire: () => ({ store, release: () => undefined }) },
    sendCommand: async (envelope: CommandEnvelope) => {
      sent.push(envelope);
      return { status: "accepted", commandId: envelope.commandId };
    },
  } as never;
  const services = {
    systemService: { info: async () => ({ homedir: "/Users/me", platform: "darwin" }) },
    mcpSyncService: {
      listWorkspaceMcpServerStatuses: async () => ({
        statuses: {
          github: { status: "connected", toolCount: 12, transport: "stdio", updatedAt: "now" },
          notion: { status: "connected", toolCount: 3, transport: "http", updatedAt: "now" },
          broken: { status: "failed", toolCount: 0, transport: "stdio", updatedAt: "now" },
        },
      }),
    },
    // Inert agent service: subscriptions return disposables, requests resolve with nothing.
    orvletAgentService: inertService(),
    taskOutputService: {
      listTaskOutputs: async () => ({
        taskId: "task-1",
        title: "Build",
        updatedAt: 1,
        outputs: Array.from({ length: 6 }, (_, index) => ({
          id: `out-${index}`,
          kind: "file",
          title: `report-${index}.md`,
          path: `docs/report-${index}.md`,
          source: "tool",
          toolCallId: `call-${index}`,
          createdAt: index,
        })),
      }),
    },
  } as unknown as IServiceAccessor;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <V4ConversationContext.Provider value={conversation}>
              <SessionInfoPaneContents
                tab={tab}
                visible
                gitSummary={{ isRepository: true, branchName: "feature/panel", headRefType: "branch" } as never}
                onOpenCodeViewer={() => undefined}
                onOpenBrowserUrl={() => undefined}
              />
            </V4ConversationContext.Provider>
          </TabStoreProvider>
        </ServiceProvider>
      </OrvletIntlProvider>,
    ),
  );
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return { container, sent };
}

test("the context section shows measured usage, its breakdown, detail and the auto-compact distance", async (t) => {
  try {
    window.localStorage.removeItem("orvlet.sessionInfo.collapsedSections");
  } catch {
    // storage may be unavailable in the DOM shim
  }
  const { container } = await mount(t, snapshot());
  const text = (selector: string) => container.querySelector(selector)?.textContent ?? "";
  assert.equal(text('[data-testid="session-info-context-percent"]'), "25% used");
  assert.match(text('[data-testid="session-info-context"]'), /50,000 \/ 200,000 tokens/);
  const categories = [...container.querySelectorAll("[data-category]")].map((row) => row.getAttribute("data-category"));
  assert.deepEqual(categories, ["messages", "system_prompt", "mcp_tools", "autocompact_buffer", "free"]);
  assert.match(text('[data-category="messages"]'), /40,000/);
  assert.match(text('[data-testid="session-info-until-compact"]'), /104,000 tokens until auto-compact/);
  assert.match(text('[data-testid="session-info-memory-files"]'), /~\/git\/app\/AGENTS\.md/);
  assert.equal(text('[data-testid="session-info-branch"]'), "feature/panel");
  assert.equal(text('[data-testid="session-info-folder-path"]'), "~/git/app");

  // Detail lists are disclosures: closed until asked, keyboard buttons with aria-expanded.
  const mcpToggle = container.querySelector<HTMLButtonElement>('[data-testid="session-info-mcp-tools"] > button')!;
  assert.equal(mcpToggle.getAttribute("aria-expanded"), "false");
  await act(async () => mcpToggle.click());
  assert.equal(mcpToggle.getAttribute("aria-expanded"), "true");
  assert.match(text('[data-testid="session-info-mcp-tools"]'), /github · search_issues812/);
  assert.match(text('[data-testid="session-info-deferred-tools"]'), /Deferred tools · 1/);

  // Connectors: status text accompanies every dot, and the task's own switch-off is respected.
  // github's tools were in the task's own last request: that is the evidence, not the Host's read.
  assert.match(text('[data-connector="github"]'), /1 toolConnected for this task/);
  assert.match(text('[data-connector="broken"]'), /Failed/);
  assert.match(text('[data-connector="notion"]'), /Off for this task/);
  assert.match(text('[data-connector="broken"]'), /Failed/);
});

test("sections collapse and expand with aria-expanded and remember the choice", async (t) => {
  const { container } = await mount(t, snapshot());
  const toggle = container.querySelector<HTMLButtonElement>('[data-session-info-toggle="context"]')!;
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const region = testDom.window.document.getElementById(toggle.getAttribute("aria-controls")!)!;
  assert.equal(region.hasAttribute("hidden"), false);
  await act(async () => toggle.click());
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(region.hasAttribute("hidden"), true);
  assert.equal(container.querySelector('[data-testid="session-info-context"]'), null);
  assert.match(toggle.textContent ?? "", /25% used/, "the summary shows while collapsed");
  assert.deepEqual(JSON.parse(window.localStorage.getItem("orvlet.sessionInfo.collapsedSections") ?? "[]"), ["context"]);
  await act(async () => toggle.click());
  assert.ok(container.querySelector('[data-testid="session-info-context"]'));
});

test("Compact now and Stop send the existing commands; Show more reveals the rest", async (t) => {
  const { container, sent } = await mount(t, snapshot());
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="session-info-compact-now"]')!.click());
  assert.equal(sent.at(-1)?.type, "compact");
  assert.equal(sent.at(-1)?.sessionId, "task-1");

  const rows = () => container.querySelectorAll('[data-testid="session-info-background-tasks"] > li').length;
  assert.equal(rows(), 5);
  const more = container.querySelector<HTMLButtonElement>('[data-testid="session-info-background-more"]')!;
  assert.match(more.textContent ?? "", /Show more \(2\)/);
  await act(async () => more.click());
  assert.equal(rows(), 7);
  const firstRow = container.querySelector('[data-background-task-key="command:work-0"]')!;
  assert.match(firstRow.textContent ?? "", /1:0\d|1m/, "elapsed time is shown");
  await act(async () => firstRow.querySelector<HTMLButtonElement>('button[aria-label^="Stop"]')!.click());
  const stop = sent.at(-1)!;
  assert.equal(stop.type, "cancelBackgroundWork");
  assert.deepEqual(stop.payload, { workId: "work-0" });
});

test("while compaction runs, or before any usage, Compact now is disabled", async (t) => {
  const running = await mount(t, snapshot({ control: { phase: "running", canStop: true, activeWorks: [{ kind: "compact" }] } }));
  assert.equal(running.container.querySelector<HTMLButtonElement>('[data-testid="session-info-compact-now"]')!.disabled, true);
  const empty = await mount(t, snapshot({ usage: { contextWindow: null, cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } }));
  assert.equal(empty.container.querySelector('[data-testid="session-info-compact-now"]'), null);
  assert.match(empty.container.textContent ?? "", /Context usage appears after the first reply/);
});
