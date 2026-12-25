// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2030 (specs/review-and-diff.md, "Keep triage"): the Review pane's Keep button beside Revert, the
// "n of N reviewed" counter, Next unreviewed, and the J / V keys (ignored while typing).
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
const WORKSPACE = "/projects/keep";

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

async function mountPane(taskId: string) {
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

test("row 2030: Keep sits beside Revert, the counter moves, the last hunk marks the file viewed, J and V work and are ignored in inputs", async () => {
  const { container, root } = await mountPane("task-keep");
  try {
    assert.equal(text(container, "git-review-hunk-progress"), "0 of 3 reviewed");

    // Expand a.ts: every hunk offers Keep beside Revert.
    const headerOf = () => container.querySelector<HTMLElement>('[data-git-pane-change-path$="a.ts"]')!;
    const fileHeader = (name: string) => container.querySelector<HTMLElement>(`[data-git-pane-change-path$="${name}"]`)!;
    const toggle = () => act(async () => headerOf().querySelector<HTMLElement>("button[aria-expanded]")!.click());
    assert.ok(headerOf(), "file header rendered");
    await toggle();
    await wait(80);
    const hunks = [...container.querySelectorAll<HTMLElement>('[data-testid="git-hunk"]')];
    assert.equal(hunks.length, 2);
    for (const item of hunks) {
      const buttons = [...item.querySelectorAll("button")].map((b) => b.getAttribute("data-testid"));
      assert.ok(buttons.includes("git-hunk-keep") && buttons.includes("git-hunk-revert"), `Keep beside Revert: ${buttons.join()}`);
    }

    // Keep the first hunk.
    await act(async () => hunks[0]!.querySelector<HTMLElement>('[data-testid="git-hunk-keep"]')!.click());
    await wait();
    assert.equal(text(container, "git-review-hunk-progress"), "1 of 3 reviewed");
    assert.equal(container.querySelectorAll('[data-hunk-kept="true"]').length, 1);
    assert.match(hunks[0]!.querySelector('[data-testid="git-hunk-keep"]')!.textContent ?? "", /Kept/);
    assert.equal(container.querySelector('[data-review-viewed="viewed"]'), null);

    // Keeping the last hunk of a.ts marks the file viewed; the counter counts the whole file.
    await act(async () => hunks[1]!.querySelector<HTMLElement>('[data-testid="git-hunk-keep"]')!.click());
    await wait(60);
    assert.equal(text(container, "git-review-hunk-progress"), "2 of 3 reviewed");
    assert.ok(container.querySelector('[data-git-pane-change-path$="a.ts"][data-review-viewed="viewed"]'), "a.ts viewed");

    // Un-keeping a hunk of the viewed file un-views it.
    await toggle();
    await wait(80);
    const reopened = [...container.querySelectorAll<HTMLElement>('[data-testid="git-hunk"]')];
    await act(async () => reopened[1]!.querySelector<HTMLElement>('[data-testid="git-hunk-keep"]')!.click());
    await wait(60);
    assert.equal(text(container, "git-review-hunk-progress"), "1 of 3 reviewed");
    assert.equal(container.querySelector('[data-git-pane-change-path$="a.ts"][data-review-viewed="viewed"]'), null);

    // J inside the pane goes to the next unreviewed hunk (a.ts second hunk) and focuses it.
    await press(headerOf(), "j");
    await wait(60);
    const focused = testDom.window.document.activeElement as HTMLElement | null;
    assert.equal(focused?.getAttribute("data-testid"), "git-hunk");
    assert.equal(focused?.getAttribute("data-hunk-kept"), "false");

    // V toggles viewed for the focused file. The mark lands asynchronously (the Host diff is slow), the file
    // collapses and the focused hunk disappears; focus must return to the file row so a second V undoes it.
    const focusedHunk = testDom.window.document.activeElement as HTMLElement;
    await press(focusedHunk, "v");
    await wait(150);
    assert.ok(container.querySelector('[data-git-pane-change-path$="b.ts"][data-review-viewed="viewed"]'));
    assert.equal(text(container, "git-review-hunk-progress"), "2 of 3 reviewed");
    const active = testDom.window.document.activeElement as HTMLElement;
    assert.ok(fileHeader('b.ts').contains(active) && active.getAttribute("aria-expanded") !== null, "focus returned to the file row");
    await press(active, "v");
    await wait(150);
    assert.equal(container.querySelector('[data-git-pane-change-path$="b.ts"][data-review-viewed="viewed"]'), null, "V twice toggles back");
    assert.equal(text(container, "git-review-hunk-progress"), "1 of 3 reviewed");

    // Typing in an input: J and V do nothing.
    const input = testDom.window.document.createElement("input");
    container.querySelector('[data-testid="git-review-toolbar"]')!.appendChild(input);
    const before = text(container, "git-review-hunk-progress");
    const typedJ = await press(input, "j");
    const typedV = await press(input, "v");
    assert.equal(typedJ.defaultPrevented, false);
    assert.equal(typedV.defaultPrevented, false);
    assert.equal(text(container, "git-review-hunk-progress"), before);
    assert.equal(container.querySelector('[data-git-pane-change-path$="a.ts"][data-review-viewed="viewed"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
