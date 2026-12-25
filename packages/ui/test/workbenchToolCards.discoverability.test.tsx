// specs/workbench-discovery-ui.md: tool cards say what they open (tooltip: reason, then description, then label)
// and the landing heading reads "Tools". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workbenchToolCards.discoverability.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { FolderIcon } from "lucide-react";
import { createTestSettingsServices, TestProviders } from "./providerTestHarness.js";
import { WorkbenchToolsLanding, workbenchToolCardTitle } from "../src/app-shell/WorkbenchToolsLanding.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";

test("the tooltip prefers the disabled reason, then the description, then the label", () => {
  assert.equal(workbenchToolCardTitle({ label: "Files" }), "Files");
  assert.equal(workbenchToolCardTitle({ label: "Files", description: "Browse files" }), "Browse files");
  assert.equal(workbenchToolCardTitle({ label: "Files", description: "Browse files", disabledReason: "Read-only" }), "Read-only");
});

test("a card with a description uses it as its title, and the heading reads Tools", async (t) => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const services = createTestSettingsServices(
    {},
    {
      pluginManagementService: {
        listPlugins: async () => ({ plugins: [], diagnostics: [], nonPluginMcpServerNames: [] }),
        getPluginReferenceCatalog: async () => ({ authority: "session", plugins: [] }),
      },
      orvletAgentService: {
        onAgentRuntimeRestarted: () => ({ dispose() {} }),
        syncAppRuntimePreferences: async () => undefined,
      },
    },
  );
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () =>
    root.render(
      <TestProviders services={services}>
        <TabStoreProvider>
          <WorkbenchToolsLanding
            workspacePath="/synthetic/project"
            recent={[]}
            suggestions={[]}
            actions={[
              { id: "files", label: "Files", icon: FolderIcon, description: "Browse and open this project's files", onOpen: () => {} },
              { id: "terminal", label: "Terminal", icon: FolderIcon, onOpen: () => {} },
              { id: "side", label: "Side chat", icon: FolderIcon, description: "A separate chat", disabledReason: "Open a chat first", onOpen: () => {} },
            ]}
          />
        </TabStoreProvider>
      </TestProviders>,
    ),
  );
  const card = (id: string) => container.querySelector<HTMLButtonElement>(`[data-side-pane-open-tab-item="${id}"]`)!;
  assert.equal(card("files").title, "Browse and open this project's files");
  assert.equal(card("terminal").title, "Terminal");
  assert.equal(card("side").title, "Open a chat first");
  assert.equal(
    card("files").querySelector("[data-tool-card-description]")?.getAttribute("data-tool-card-description"),
    "Browse and open this project's files",
    "the muted second line carries the description",
  );
  assert.equal(card("files").textContent?.trim(), "Files", "the card's text stays its label");
  assert.ok(card("terminal").querySelector("[data-tool-card-description]") === null);
  assert.equal(container.querySelector("#workbench-tools-heading")?.textContent, "Tools");
  assert.doesNotMatch(container.textContent ?? "", /Open a surface/u);
});
