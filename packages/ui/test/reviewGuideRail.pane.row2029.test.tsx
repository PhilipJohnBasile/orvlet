// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2029 (specs/review-and-diff.md, "Guide rail"): the guide rail in the real Review pane: verdict, numbered reading order,
// Start, Next (N) and Back (P), disabled steps skipped, scrolling to the file or finding.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitDiffHunk, GitDiffFilePatch } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { StoreProvider } from "../src/store/StoreProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GitPane } from "../src/GitPane.js";
import { useChangeReviewStore, type ChangeReviewEntry } from "../src/lib/changeReviewStore.js";
import { getChangeReviewKey } from "../src/lib/changeReview.js";
import { addGitWorkbenchListener, type GitWorkbenchRequest } from "../src/git-graph/gitWorkbenchRequests.js";
import type { GitPaneFileChange, GitPaneRepositoryState } from "../src/hooks/useGitRepository.js";

const unsubscribe = () => {};
const subscribe = () => unsubscribe;
const broadcastService = new Proxy({}, { get: () => subscribe }) as never;
// JSDOM has no layout; the virtualized file list needs a viewport and row heights to render rows.
const elementProto = testDom.window.HTMLElement.prototype as unknown as Record<string, unknown>;
for (const name of ["offsetHeight", "clientHeight"]) Object.defineProperty(elementProto, name, { configurable: true, get: () => 120 });
for (const name of ["offsetWidth", "clientWidth"]) Object.defineProperty(elementProto, name, { configurable: true, get: () => 600 });
elementProto.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 600, bottom: 120, width: 600, height: 120, toJSON: () => ({}) });
elementProto.scrollIntoView = () => {};
const noop = () => undefined;
const platform = new Proxy({ onSettingsChanged: subscribe }, { get: (target, name) => name === "onSettingsChanged" ? target.onSettingsChanged : name === "then" ? undefined : noop }) as never;
// Any service call returns something that is both an unsubscribe function and a promise of nothing.
const inertResult = (): unknown =>
  new Proxy(() => {}, {
    get: (_t, name) =>
      name === "then" ? (resolve?: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve) : name === Symbol.toPrimitive ? () => "" : inertResult,
    apply: () => inertResult(),
  });
const inertService = (): unknown => new Proxy({}, { get: (_t, name) => (name === "then" ? undefined : inertResult) });
const wait = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const WORKSPACE = "/projects/guide";

function hunk(start: number, removed: string, added: string): GitDiffHunk {
  return {
    oldStart: start,
    oldLines: 1,
    newStart: start,
    newLines: 1,
    section: "",
    fingerprint: `fp-${start}-${added}`,
    lines: [
      { kind: "remove", text: removed, noNewlineAtEnd: false },
      { kind: "add", text: added, noNewlineAtEnd: false },
    ],
  };
}

const FILES: Record<string, GitDiffHunk[]> = {
  "a.ts": [hunk(1, "one", "ONE"), hunk(40, "two", "TWO")],
  "b.ts": [hunk(3, "three", "THREE")],
};

function change(path: string): GitPaneFileChange {
  return {
    path: `${WORKSPACE}/${path}`,
    repoRelativePath: path,
    workspaceRelativePath: path,
    kind: "modified",
    section: "unstaged",
    added: FILES[path]!.length,
    removed: FILES[path]!.length,
    isStaged: false,
    isUntracked: false,
    isConflicted: false,
    diff: null,
  };
}

function gitState(): GitPaneRepositoryState {
  const changes = Object.keys(FILES).map(change);
  const empty = (id: "staged" | "branch" | "commit" | "last-turn", readonly: boolean) => ({ id, readonly, sections: [], comparisonLabel: null, turnIndex: null });
  return {
    workspaceKey: WORKSPACE,
    summary: { isRepository: true, isGitAvailable: true, isDirty: true, ahead: 0, behind: 0, workspacePath: WORKSPACE } as never,
    identity: { userName: null, userEmail: null, nameSource: null, emailSource: null, scopeLabel: null } as never,
    placeholder: { enabled: false },
    loading: false,
    error: null,
    revision: 1,
    sourceOptions: [
      { id: "unstaged", count: changes.length, readonly: false, disabled: false },
      { id: "staged", count: 0, readonly: false, disabled: false },
      { id: "branch", count: 0, readonly: true, disabled: false },
      { id: "commit", count: 0, readonly: true, disabled: false },
      { id: "last-turn", count: 0, readonly: true, disabled: false },
    ],
    datasets: {
      unstaged: { id: "unstaged", readonly: false, sections: [{ id: "unstaged", changes }], comparisonLabel: null, turnIndex: null },
      staged: empty("staged", false),
      branch: empty("branch", true),
      commit: empty("commit", true),
      "last-turn": empty("last-turn", true),
    },
  } as GitPaneRepositoryState;
}

function services(): IServiceAccessor {
  const git = {
    getDiffHunks: async ({ path }: { path: string }) => {
      const name = path.split("/").pop()!;
      const file: GitDiffFilePatch = { headerLines: [], oldPath: name, newPath: name, isNewFile: false, isDeletedFile: false, isRename: false, isBinary: false, hunks: FILES[name] ?? [] };
      return { status: "ok", file };
    },
    getDiff: async ({ path }: { path: string }) => (await new Promise((resolve) => setTimeout(resolve, 40)), { path, availability: "patch", patch: `@@ ${path}\n-x\n+y\n`, beforeContent: null, afterContent: null }),
  };
  const gitService = new Proxy(git, { get: (target, name) => (name in target ? (target as Record<string | symbol, unknown>)[name] : async () => ({ ok: false })) });
  // Plan-step reviews (row 2028) mount in the same pane; none exist here.
  const planStepReviewService = { list: async () => [], onDidChange: () => ({ dispose() {} }) };
  const known: Record<string, unknown> = { gitService, planStepReviewService, reviewCommentService: { list: async () => [] } };
  // Stable identities: effects keyed on a service must not re-run on every render.
  return new Proxy(known, {
    get: (target, name) => {
      if (typeof name !== "string") return undefined;
      if (!(name in target)) target[name] = inertService();
      return target[name];
    },
  }) as unknown as IServiceAccessor;
}

async function mountPane(taskId: string, workspaceIdentity?: string) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
        <StoreProvider broadcastService={broadcastService}>
        <TabStoreProvider>
          <ServiceProvider services={services()}>
            <GitPane
              workspacePath={WORKSPACE}
              {...(workspaceIdentity ? { workspaceIdentity } : {})}
              taskId={taskId}
              gitState={gitState()}
              selectedSourceId="unstaged"
              fileChangeFindActiveIndex={-1}
              fileChangeFindNavigationRequestId={0}
              fileChangeFindQuery=""
              onFileChangeFindMatchCountChange={() => {}}
              onSelectSource={() => {}}
              onClose={() => {}}
              onRefresh={() => {}}
            />
          </ServiceProvider>
        </TabStoreProvider>
        </StoreProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await wait(80);
  return { container, root };
}

const text = (container: Element, testId: string) => container.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim();

const press = async (target: Element, key: string) => {
  const event = new testDom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key });
  await act(async () => void target.dispatchEvent(event));
  return event;
};

function seedEntry(readingOrder: Array<{ path: string; why: string }>): void {
  const key = getChangeReviewKey({ workspacePath: WORKSPACE, sourceId: "unstaged" });
  const entry: ChangeReviewEntry = {
    key,
    operationId: "op-guide",
    status: "done",
    startedAt: 1,
    finishedAt: 2,
    phase: "finishing",
    detail: null,
    sourceLabel: "unstaged changes",
    reviewed: [],
    skipped: [],
    findings: [],
    droppedCount: 0,
    dismissedIds: [],
    sentIds: [],
    usage: null,
    costUsd: undefined,
    model: null,
    summary: "The change is small. Read the contract first.",
    readingOrder,
    reviewers: null,
    consensus: null,
    reviewRules: null,
    simplifyEdits: [],
    editStates: {},
    error: null,
  };
  useChangeReviewStore.getState().replace(entry);
}

test("row 2029: the guide rail shows verdict, summary and numbered steps; Start, Next and Back walk them, skipping a file outside the view", async () => {
  seedEntry([
    { path: "a.ts", why: "The contract" },
    { path: "missing/outside.ts", why: "Not in this view" },
    { path: "b.ts", why: "The implementation" },
  ]);
  const { container, root } = await mountPane("task-guide");
  try {
    assert.ok(container.querySelector('[data-testid="review-guide-rail"]'), "rail mounted");
    assert.equal(text(container, "review-guide-verdict"), "No issues found");
    assert.match(text(container, "review-guide-summary") ?? "", /Read the contract first/);
    const steps = [...container.querySelectorAll<HTMLElement>('[data-testid="review-guide-step"]')];
    assert.deepEqual(steps.map((step) => step.dataset.enabled), ["true", "false", "true"]);
    assert.match(steps[1]!.textContent ?? "", /not in this view/);
    assert.match(steps[0]!.textContent ?? "", /1\.\s*a\.ts\s*The contract/);

    // Start goes to step 1 and expands that file.
    await act(async () => container.querySelector<HTMLElement>('[data-testid="review-guide-start"]')!.click());
    await wait(80);
    assert.equal(text(container, "review-guide-position"), "1 of 3");
    assert.equal(container.querySelector<HTMLElement>('[data-testid="review-guide-steps"] [data-current="true"]')?.textContent?.includes("a.ts"), true);
    assert.equal(container.querySelector<HTMLElement>('[data-git-pane-change-path$="a.ts"] button[aria-expanded]')?.getAttribute("aria-expanded"), "true");
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="review-guide-back"]')!.disabled, true);

    // Next skips the disabled step 2.
    await act(async () => container.querySelector<HTMLElement>('[data-testid="review-guide-next"]')!.click());
    await wait(80);
    assert.equal(text(container, "review-guide-position"), "3 of 3");
    assert.equal(container.querySelector<HTMLElement>('[data-git-pane-change-path$="b.ts"] button[aria-expanded]')?.getAttribute("aria-expanded"), "true");
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="review-guide-next"]')!.disabled, true);

    // P goes back (skipping step 2 again); N goes forward. The keys are ignored while typing.
    const pane = container.querySelector<HTMLElement>('[data-testid="review-guide-rail"]')!;
    const backEvent = await press(pane, "p");
    await wait(60);
    assert.equal(backEvent.defaultPrevented, true);
    assert.equal(text(container, "review-guide-position"), "1 of 3");
    await press(pane, "n");
    await wait(60);
    assert.equal(text(container, "review-guide-position"), "3 of 3");
    const input = testDom.window.document.createElement("input");
    pane.appendChild(input);
    const typed = await press(input, "p");
    assert.equal(typed.defaultPrevented, false);
    assert.equal(text(container, "review-guide-position"), "3 of 3");
  } finally {
    await act(async () => root.unmount());
    useChangeReviewStore.getState().clear(getChangeReviewKey({ workspacePath: WORKSPACE, sourceId: "unstaged" }));
  }
});

test("row 2029: without a reading order there is no guide rail; with none of its files in view Start is disabled", async () => {
  seedEntry([]);
  const first = await mountPane("task-guide-none");
  try {
    assert.equal(first.container.querySelector('[data-testid="review-guide-rail"]'), null);
  } finally {
    await act(async () => first.root.unmount());
  }
  seedEntry([{ path: "elsewhere/x.ts", why: "Not in view" }]);
  const second = await mountPane("task-guide-outside");
  try {
    const start = second.container.querySelector<HTMLButtonElement>('[data-testid="review-guide-start"]');
    assert.ok(start);
    assert.equal(start.disabled, true);
  } finally {
    await act(async () => second.root.unmount());
    useChangeReviewStore.getState().clear(getChangeReviewKey({ workspacePath: WORKSPACE, sourceId: "unstaged" }));
  }
});

test("specs/git-cli-open.md: the Review toolbar's History and tools opens the workbench on the pane's repository and identity", async () => {
  seedEntry([]);
  const requests: GitWorkbenchRequest[] = [];
  const stop = addGitWorkbenchListener((request) => requests.push(request));
  try {
    for (const workspaceIdentity of [undefined, "ssh://host/projects/guide"]) {
      const pane = await mountPane(`task-history-${workspaceIdentity ? "remote" : "local"}`, workspaceIdentity);
      try {
        const button = pane.container.querySelector<HTMLButtonElement>('[data-testid="git-review-history-and-tools"]');
        assert.ok(button, "the History and tools button renders in the real pane");
        await act(async () => button.click());
      } finally {
        await act(async () => pane.root.unmount());
      }
    }
    assert.deepEqual(requests, [
      { workspacePath: WORKSPACE, view: { kind: "history" } },
      { workspacePath: WORKSPACE, workspaceIdentity: "ssh://host/projects/guide", view: { kind: "history" } },
    ]);
  } finally {
    stop();
    useChangeReviewStore.getState().clear(getChangeReviewKey({ workspacePath: WORKSPACE, sourceId: "unstaged" }));
  }
});
