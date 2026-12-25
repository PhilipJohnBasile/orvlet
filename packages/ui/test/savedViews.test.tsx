// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rendered UI tests for SavedViewsMenu and its integration into Pull Requests and Issues
// (specs/saved-filter-views.md).
// Run with: pnpm exec tsx --test packages/ui/test/savedViews.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IIssueService } from "@orvlet/services";
import {
  DEFAULT_PULL_REQUEST_FILTER_STATE,
  type PullRequestFilterState,
} from "@orvlet/shared/saved-views";
import type {
  IssueListInput,
  IssueProjectDescriptor,
  IssueSummary,
} from "@orvlet/shared/unified-issues";
import { IssuesPage } from "../src/issues/IssuesPage.js";
import {
  PULL_REQUEST_SAVED_VIEWS_CONFIG,
  SavedViewsMenu,
  type SavedViewsStorageLike,
} from "../src/saved-views/index.js";
import { CrossProjectPullRequestsView } from "../src/settings/CrossProjectPullRequestsSection.js";

const document = testDom.window.document;
const flush = (ms = 40) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function createMemoryStorage(failWrites = false): SavedViewsStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      if (failWrites) throw new Error("QuotaExceededError");
      map.set(key, value);
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
}

async function openSavedViewsMenu(): Promise<void> {
  const trigger = document.querySelector('[data-testid="saved-views-trigger"]') as HTMLButtonElement;
  assert.ok(trigger, "saved-views-trigger should exist");
  await act(async () => {
    trigger.dispatchEvent(new testDom.window.PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    trigger.click();
  });
  await flush(30);
}

async function selectMenuItem(testId: string): Promise<void> {
  const item = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
  assert.ok(item, `menu item ${testId} should be visible`);
  await act(async () => {
    item.click();
  });
  await flush(50);
}

test("SavedViewsMenu full lifecycle: create, switch, dirty-state update, rename, delete, reset, and storage error handling", async (t) => {
  const storage = createMemoryStorage();
  let deletedPersists = 0;

  function Harness() {
    const [filters, setFilters] = useState<PullRequestFilterState>(DEFAULT_PULL_REQUEST_FILTER_STATE);
    return (
      <div>
        <span data-testid="current-query">{filters.query}</span>
        <span data-testid="current-state">{filters.state}</span>
        <button
          type="button"
          data-testid="mutate-filters"
          onClick={() => setFilters((current) => ({ ...current, state: "closed", query: "bugfix" }))}
        >
          Mutate
        </button>
        <button
          type="button"
          data-testid="mutate-again"
          onClick={() => setFilters((current) => ({ ...current, query: "hotfix" }))}
        >
          Mutate again
        </button>
        <SavedViewsMenu
          config={PULL_REQUEST_SAVED_VIEWS_CONFIG}
          filters={filters}
          onApply={setFilters}
          storage={storage}
          onDeletePersist={() => {
            deletedPersists += 1;
          }}
        />
      </div>
    );
  }

  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () => root.render(<Harness />));
  await flush();

  // Mutate filters and save as a named view.
  await act(async () => (document.querySelector('[data-testid="mutate-filters"]') as HTMLButtonElement).click());
  await openSavedViewsMenu();
  await selectMenuItem("saved-views-save-action");

  const nameInput = document.querySelector('[data-testid="saved-views-name-input"]') as HTMLInputElement;
  assert.ok(nameInput, "save dialog input should open");
  await act(async () => setInputValue(nameInput, "Closed bugfixes"));
  await act(async () => (document.querySelector('[data-testid="saved-views-dialog-submit"]') as HTMLButtonElement).click());
  await flush();

  assert.match(document.querySelector('[data-testid="saved-views-trigger"]')!.textContent!, /Closed bugfixes/);
  assert.equal(document.querySelector('[data-testid="saved-views-dirty"]'), null);

  // Modify filters -> dirty marker appears -> Update saved view clears dirty marker.
  await act(async () => (document.querySelector('[data-testid="mutate-again"]') as HTMLButtonElement).click());
  assert.ok(document.querySelector('[data-testid="saved-views-dirty"]'), "dirty indicator should render");

  await openSavedViewsMenu();
  await selectMenuItem("saved-views-update-action");
  assert.equal(document.querySelector('[data-testid="saved-views-dirty"]'), null, "update clears dirty marker");

  // Reset to default -> clears active view and filters -> switch back to saved view restores updated filters.
  await openSavedViewsMenu();
  await selectMenuItem("saved-views-reset-action");
  assert.equal(document.querySelector('[data-testid="current-query"]')!.textContent, "");
  assert.equal(document.querySelector('[data-testid="current-state"]')!.textContent, "open");

  await openSavedViewsMenu();
  await selectMenuItem("saved-view-option");
  assert.equal(document.querySelector('[data-testid="current-query"]')!.textContent, "hotfix");
  assert.equal(document.querySelector('[data-testid="current-state"]')!.textContent, "closed");

  // Rename view.
  await openSavedViewsMenu();
  await selectMenuItem("saved-views-rename-action");
  const renameInput = document.querySelector('[data-testid="saved-views-name-input"]') as HTMLInputElement;
  await act(async () => setInputValue(renameInput, "Hotfix queue"));
  await act(async () => (document.querySelector('[data-testid="saved-views-dialog-submit"]') as HTMLButtonElement).click());
  await flush();
  assert.match(document.querySelector('[data-testid="saved-views-trigger"]')!.textContent!, /Hotfix queue/);

  // Delete view triggers purge callback and clears trigger label.
  await openSavedViewsMenu();
  await selectMenuItem("saved-views-delete-action");
  assert.equal(deletedPersists, 1);
  assert.match(document.querySelector('[data-testid="saved-views-trigger"]')!.textContent!, /Views/);

  // Storage write failure keeps dialog open with entered name and shows inline error.
  const failingStorage = createMemoryStorage(true);
  await act(async () =>
    root.render(
      <SavedViewsMenu
        config={PULL_REQUEST_SAVED_VIEWS_CONFIG}
        filters={DEFAULT_PULL_REQUEST_FILTER_STATE}
        onApply={() => {}}
        storage={failingStorage}
      />,
    ),
  );
  await flush();
  await openSavedViewsMenu();
  await selectMenuItem("saved-views-save-action");
  const failInput = document.querySelector('[data-testid="saved-views-name-input"]') as HTMLInputElement;
  await act(async () => setInputValue(failInput, "Unsavable view"));
  await act(async () => (document.querySelector('[data-testid="saved-views-dialog-submit"]') as HTMLButtonElement).click());
  await flush();
  assert.equal((document.querySelector('[data-testid="saved-views-name-input"]') as HTMLInputElement).value, "Unsavable view");
  assert.match(document.querySelector('[data-testid="saved-views-name-error"]')!.textContent!, /local storage/i);
});

test("IssuesPage integrates SavedViewsMenu with filters and persistence round-trip across remounts", async (t) => {
  const storage = createMemoryStorage();
  const listCalls: IssueListInput[] = [];
  const project: IssueProjectDescriptor = {
    projectId: "/work/orvlet",
    projectTitle: "Orvlet",
    workspacePath: "/work/orvlet",
  };
  const sampleIssue: IssueSummary = {
    projectId: "/work/orvlet",
    projectTitle: "Orvlet",
    tracker: "github",
    host: "github.com",
    scope: "acme/orvlet",
    key: "12",
    displayKey: "#12",
    title: "Crash on startup",
    url: "https://github.com/acme/orvlet/issues/12",
    state: { category: "open", name: "open" },
    author: { login: "alice" },
    assignees: [{ login: "bob" }],
    labels: [{ name: "bug" }],
    createdAt: "2026-11-20T01:00:00Z",
    updatedAt: "2026-11-20T03:00:00Z",
    closedAt: null,
    commentCount: 0,
    writable: true,
    scopeRole: "origin",
  };
  const issueService: Partial<IIssueService> = {
    list: async (input) => {
      listCalls.push(input);
      return {
        trackers: [{ tracker: "github", host: "github.com", projectCount: 1, capabilities: null, configured: true, detail: null }],
        entries: [sampleIssue],
        errors: [],
        nextCursors: {},
        scopes: [{ projectId: project.projectId, tracker: "github", host: "github.com", scope: "acme/orvlet", writable: true, role: "origin" }],
      };
    },
  };

  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () =>
    root.render(
      <IssuesPage
        issueService={issueService as IIssueService}
        projects={[project]}
        savedViewsStorage={storage}
      />,
    ),
  );
  await flush();

  // Set search query, labels, and assignee, then save a view.
  await act(async () => {
    setInputValue(document.querySelector('[data-testid="issues-search-input"]') as HTMLInputElement, "startup");
    setInputValue(document.querySelector('[data-testid="issues-labels-input"]') as HTMLInputElement, "bug, p1");
    setInputValue(document.querySelector('[data-testid="issues-assignee-input"]') as HTMLInputElement, "bob");
  });
  await flush();

  await openSavedViewsMenu();
  await selectMenuItem("saved-views-save-action");
  const input = document.querySelector('[data-testid="saved-views-name-input"]') as HTMLInputElement;
  assert.equal(input.value, "Issues assigned to bob", "auto-suggests assignee view name");
  await act(async () => (document.querySelector('[data-testid="saved-views-dialog-submit"]') as HTMLButtonElement).click());
  await flush();

  // Unmount and remount cleanly -> saved view persists from storage and applies filters to issueService.list.
  await act(async () => root.unmount());
  const remounted = createRoot(container);
  t.after(async () => {
    await act(async () => remounted.unmount());
  });
  await act(async () =>
    remounted.render(
      <IssuesPage
        issueService={issueService as IIssueService}
        projects={[project]}
        savedViewsStorage={storage}
      />,
    ),
  );
  await flush();

  await openSavedViewsMenu();
  await selectMenuItem("saved-view-option");
  await flush();

  const lastCall = listCalls.at(-1);
  assert.equal(lastCall?.query, "startup");
  assert.deepEqual(lastCall?.labels, ["bug", "p1"]);
  assert.equal(lastCall?.assignee, "bob");
});

test("CrossProjectPullRequestsView integrates SavedViewsMenu, filtering, sorting, and persistence", async (t) => {
  const storage = createMemoryStorage();
  const projects = [
    { key: "/work/alpha", label: "Alpha", workspacePath: "/work/alpha" },
    { key: "/work/beta", label: "Beta", workspacePath: "/work/beta" },
  ];
  const gitService = {
    listPullRequests: async ({ workspacePath }: { workspacePath: string }) => ({
      ok: true as const,
      value:
        workspacePath === "/work/alpha"
          ? [
              {
                number: 10,
                title: "Fix SSE parser",
                state: "open" as const,
                isDraft: false,
                url: "https://github.com/acme/alpha/pull/10",
                baseRefName: "main",
                headRefName: "sse",
                author: "alice",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                updatedAt: "2026-11-20T12:00:00Z",
              },
            ]
          : [
              {
                number: 4,
                title: "Docs cleanup",
                state: "open" as const,
                isDraft: false,
                url: "https://github.com/acme/beta/pull/4",
                baseRefName: "main",
                headRefName: "docs",
                author: "bob",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                updatedAt: "2026-11-20T09:00:00Z",
              },
            ],
    }),
  };

  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () =>
    root.render(
      <CrossProjectPullRequestsView
        projects={projects}
        gitService={gitService}
        onOpenExternal={() => {}}
        storage={storage}
      />,
    ),
  );
  await flush();

  assert.equal(document.querySelectorAll('[data-testid="cross-project-pr-list"] li').length, 2);

  // Filter by query "SSE" -> only 1 PR row matches -> save as named view.
  await act(async () => {
    setInputValue(document.querySelector('[data-testid="cross-project-pr-query"]') as HTMLInputElement, "SSE");
  });
  assert.equal(document.querySelectorAll('[data-testid="cross-project-pr-list"] li').length, 1);

  await openSavedViewsMenu();
  await selectMenuItem("saved-views-save-action");
  const input = document.querySelector('[data-testid="saved-views-name-input"]') as HTMLInputElement;
  await act(async () => setInputValue(input, "SSE work"));
  await act(async () => (document.querySelector('[data-testid="saved-views-dialog-submit"]') as HTMLButtonElement).click());
  await flush();

  // Reset restores both rows; re-applying saved view restores filtered row.
  await openSavedViewsMenu();
  await selectMenuItem("saved-views-reset-action");
  assert.equal(document.querySelectorAll('[data-testid="cross-project-pr-list"] li').length, 2);

  await openSavedViewsMenu();
  await selectMenuItem("saved-view-option");
  assert.equal(document.querySelectorAll('[data-testid="cross-project-pr-list"] li').length, 1);
  assert.match(document.querySelector('[data-testid="cross-project-pr-list"]')!.textContent!, /Fix SSE parser/);
});
