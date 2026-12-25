import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ProjectHoverCard } from "../src/sidebar-tasks/SidebarHoverCards.js";

// specs/sidebar-organization.md, "Hover cards": the cards are pointer previews; keyboard focus (for
// example the focus a click leaves on a project row) must not open one over the conversation.
test("focusing a project row does not open its hover card", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const services = {
    gitService: { getRepositorySummary: async () => ({ isRepository: false }) },
  } as unknown as IServiceAccessor;
  try {
    await act(async () =>
      root.render(
        <div data-workspace-sidebar-panel="true">
          <ProjectHoverCard
            label="project"
            facts={{ activeTaskCount: 0, attentionTaskCount: 0, worktree: null }}
            workspacePath="/local/project"
            services={services}
          >
            <button type="button" data-testid="project-row">
              project
            </button>
          </ProjectHoverCard>
        </div>,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="project-row"]')!;
    await act(async () => {
      trigger.focus();
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    assert.equal(testDom.window.document.activeElement, trigger, "focus itself is unchanged");
    assert.equal(
      testDom.window.document.querySelector('[data-testid="project-hover-card"]'),
      null,
      "no card opens on focus",
    );
  } finally {
    await act(async () => root.unmount());
  }
});
